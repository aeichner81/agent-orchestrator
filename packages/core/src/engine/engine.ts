// Carries out what decide() asks for. All I/O goes through the ports in EngineDeps.
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { loadAgents, type AgentDefinition } from '../config/agents.js';
import { loadConfig } from '../config/config.js';
import { EVENTS_FILE, parseEventLog, RunLog } from '../events/log.js';
import { agentId, attemptKey, replay, type RunState } from '../events/reducer.js';
import { taskBranch, worktreePath, type Workspace } from '../git/workspace.js';
import type { RelayEvent } from '../events/types.js';
import { extractAcceptanceCriteria } from '../graph/specCriteria.js';
import { validateTaskGraph } from '../graph/validate.js';
import { buildReport } from '../report/report.js';
import {
  AgentResultSchema, AgentRoleSchema, CallLimitError, RESULT_KIND, UsageLimitError,
  type AgentCall, type AgentInput, type AgentResult, type AgentRole,
} from '../runners/types.js';
import { decide, finalSummary, gateDraft, type Action, type Draft } from './decide.js';
import type { BudgetView, EngineDeps, RunResult } from './ports.js';
import { buildPrompt, summarisePrompt } from './prompt.js';
import type { Store } from '../store.js';

export const planDirOf = (targetDir: string) => join(targetDir, '.relay', 'plan');
export const runDirOf = (targetDir: string, runId: string) => join(targetDir, '.relay', 'runs', runId);

class AgentFailure extends Error {
  constructor(
    readonly agent: string,
    readonly taskId: string | null,
    cause: unknown,
  ) {
    super(`${agent} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/** Ctrl+C. Nothing is recorded, so the log stays as it was and the run can be resumed. */
export class InterruptedError extends Error {
  constructor(readonly runId: string) {
    super(`Run ${runId} was interrupted`);
  }
}

/** The most of a patch that is kept for the dashboard (D68). */
const MAX_SAVED_PATCH_CHARS = 200_000;
/** The most of a task's patch that goes into the Reviewer's prompt. */
const MAX_PATCH_CHARS = 50_000;

type PromptAction = Extract<Action, { kind: `ask_${string}` }>;

class Execution {
  private readonly abort = new AbortController();
  private readonly calls = new Set<Promise<void>>();
  private prompt: Promise<void> | null = null;
  private failure: { error: unknown } | null = null;
  /** Set when the run ends, so that late results are ignored. */
  private closed = false;
  /** Git changes shared files, so Relay's own Git steps take turns. */
  private gitQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly log: RunLog,
    private readonly deps: EngineDeps,
    private readonly agents: Record<string, AgentDefinition>,
  ) {}

  private get state(): RunState {
    return this.log.state;
  }

  private async emit(draft: Draft): Promise<void> {
    if (this.closed) return;
    const ts = (this.deps.clock?.() ?? new Date()).toISOString();
    const event = { ts, ...draft } as RelayEvent;
    await this.log.append(event);
    this.deps.onEvent?.(event);
  }

  async drive(): Promise<void> {
    const outside = this.deps.signal;
    let interrupt = () => {};
    const interrupted = new Promise<void>((resolve) => (interrupt = resolve));
    outside?.addEventListener('abort', interrupt, { once: true });
    try {
      while (this.state.status === 'running') {
        if (outside?.aborted) throw new InterruptedError(this.state.runId);
        // Decide only from a state with nothing still queued, or a call could start after the
        // budget cap was reached. No await may come between this loop and decide().
        while (this.log.isWriting) await this.log.settled();
        if (this.failure) {
          await this.fail(this.failure.error);
          continue;
        }
        if (await this.step(decide(this.state))) continue;
        const waiting = [...this.calls, ...(this.prompt ? [this.prompt] : [])];
        if (waiting.length === 0) throw new Error('The run has nothing to do and nothing to wait for');
        await Promise.race([...waiting, interrupted]);
      }
    } finally {
      outside?.removeEventListener('abort', interrupt);
      this.closed = true;
      this.abort.abort();
      // Let stopped calls finish stopping, so that no agent outlives the run.
      await Promise.all(this.calls);
    }
  }

  /** Does one thing. Returns false when there is nothing to start. */
  private async step(actions: Action[]): Promise<boolean> {
    for (const action of actions) {
      switch (action.kind) {
        case 'emit':
          await this.emit(action.event);
          return true;
        case 'save_answers':
          await this.saveAnswers();
          return true;
        case 'validate_plan':
          await this.validatePlan();
          return true;
        case 'finish':
          await this.finish(action.outcome, action.message);
          return true;
        case 'pause':
          await this.pause();
          return true;
        case 'call':
          await this.startCall(action.role, action.taskId);
          return true;
        default:
          if (this.prompt) break;
          this.prompt = this.track(this.ask(action), () => (this.prompt = null));
          return true;
      }
    }
    return false;
  }

  /** Background work never rejects: a failure is recorded and handled by the main loop. */
  private track(work: Promise<void>, done: () => void): Promise<void> {
    return work
      .catch((error: unknown) => {
        if (!this.abort.signal.aborted) this.failure ??= { error };
      })
      .finally(done);
  }

  private async stopCalls(): Promise<void> {
    this.abort.abort();
    // A prompt may still be waiting for a person, so only agent calls are awaited.
    await Promise.all(this.calls);
  }

  private async finish(outcome: NonNullable<RunState['outcome']>, message: string | null) {
    await this.stopCalls();
    await this.emit({ type: 'run_finished', agent: 'engine', taskId: null, payload: { outcome, message } });
  }

  private pause(): Promise<void> {
    const spentUsd = this.state.cost.totalUsd;
    const capUsd = this.state.config.budget.maxUsdPerRun;
    return this.emit({
      type: 'run_paused', agent: 'engine', taskId: null,
      payload: {
        kind: 'budget',
        cap: 'run',
        reason: `The estimated cost of this run, $${spentUsd.toFixed(2)}, has reached its cap of $${capUsd.toFixed(2)}`,
        spentUsd, capUsd,
      },
    });
  }

  /** D32: a failed agent pauses the run, so `resume` can try that call again. */
  private async fail(error: unknown): Promise<void> {
    if (!(error instanceof AgentFailure)) throw error;
    const cause = error.cause;
    await this.stopCalls();
    await this.emit({
      type: 'error', agent: error.agent, taskId: error.taskId,
      payload: { kind: 'agent_failed', message: error.message, errors: [], source: null },
    });
    await this.emit({
      type: 'run_paused', agent: 'engine', taskId: null,
      payload: {
        kind: cause instanceof UsageLimitError ? 'rate_limit' : cause instanceof CallLimitError ? 'budget' : 'agent_failed',
        ...(cause instanceof CallLimitError ? { cap: cause.cap } : {}),
        reason: error.message,
        spentUsd: this.state.cost.totalUsd,
        capUsd: null,
      },
    });
  }

  private locked<T>(work: () => Promise<T>): Promise<T> {
    const next = this.gitQueue.then(work, work);
    this.gitQueue = next.catch(() => {});
    return next;
  }

  /** The task's own folder, for the roles that work in one in a real run (AC-16). */
  private treeFor(role: AgentRole, taskId: string | null): string | null {
    const inTree = role === 'builder' || role === 'tester' || role === 'reviewer';
    return this.deps.workspace && inTree && taskId ? worktreePath(this.state.targetDir, taskId) : null;
  }

  private buildCall(role: AgentRole, taskId: string | null): AgentCall {
    const state = this.state;
    const base = this.agents[role] as AgentDefinition;
    // D56: a cap the operator raised replaces the agent file's own limit.
    const { raised } = state;
    const definition: AgentDefinition = {
      ...base,
      ...(raised.callUsd !== null ? { maxBudgetUsd: raised.callUsd } : {}),
      ...(raised.callTurns !== null ? { maxTurns: raised.callTurns } : {}),
    };
    const task = state.planning.graph?.tasks.find((t) => t.id === taskId) ?? null;
    const attempt = (state.attempts[attemptKey(role, taskId)] ?? 0) + 1;
    const tree = this.treeFor(role, taskId);
    const home = tree ?? state.targetDir;
    const input: AgentInput = {
      // D66: agents can't read outside their folder, so a worktree gets its own copy.
      specPath: tree ? join(tree, '.relay', 'spec.md') : state.agentSpecPath,
      ...(state.claudeMd ? { projectRules: join(home, 'CLAUDE.md') } : {}),
      task,
      answers: state.analysis.answers,
      feedback: role === 'builder' && taskId ? (state.tasks[taskId]?.feedback ?? []) : [],
      planErrors: role === 'planner' ? state.planning.errors : [],
      ...(role === 'tester'
        ? { testing: { command: state.config.commands.test, paths: state.config.testPaths } }
        : {}),
      ...(role === 'tester' && taskId && state.tasks[taskId]?.retest
        ? { retest: state.tasks[taskId].retest }
        : {}),
    };
    return {
      callId: `${agentId(role, taskId)}:${attempt}`,
      role,
      agentId: agentId(role, taskId),
      taskId,
      attempt,
      definition,
      input,
      prompt: buildPrompt(input),
      cwd: home,
      runDir: this.log.runDir,
      protectedPaths: [state.specPath],
      editable: [],
      commands: state.config.commands,
      testPaths: state.config.testPaths,
      limits: state.config.budget,
    };
  }

  /** The patch is cut at a size a model can read in one go, and the Reviewer is told. */
  private async diffFor(workspace: Workspace, taskId: string): Promise<NonNullable<AgentInput['diff']>> {
    const diff = await workspace.diffFor(this.state.targetDir, taskId);
    const truncated = diff.patch.length > MAX_PATCH_CHARS;
    return { ...diff, patch: truncated ? diff.patch.slice(0, MAX_PATCH_CHARS) : diff.patch, truncated };
  }

  private async startCall(role: AgentRole, taskId: string | null): Promise<void> {
    const call = this.buildCall(role, taskId);
    // In a real run Relay integrates by itself, and only a conflict needs a model (D58).
    const byRelay = role === 'integrator' && this.deps.workspace !== undefined;
    await this.emit({
      type: 'agent_started', agent: call.agentId, taskId,
      payload: {
        callId: call.callId, role, attempt: call.attempt, model: byRelay ? 'relay' : call.definition.model,
        promptSummary: summarisePrompt(role, call.input, call.attempt),
      },
    });
    const run = byRelay ? this.integrate(call) : this.consume(call);
    const work: Promise<void> = this.track(run, () => this.calls.delete(work));
    this.calls.add(work);
  }

  /** AC-29: one file for each agent and attempt. A call run again is added to it. */
  private async collect(call: AgentCall): Promise<AgentResult | null> {
    const { store } = this.deps;
    const name = `${call.role}${call.taskId ? `-${call.taskId}` : ''}-${call.attempt}.jsonl`;
    const path = join(this.log.runDir, 'transcripts', name);
    let writing = Promise.resolve();
    const save = (line: string) => {
      writing = writing.then(() => store.appendText(path, `${line}\n`));
      // Reported when the call ends, so it is not left unhandled until then.
      writing.catch(() => {});
    };
    const startedAt = (this.deps.clock?.() ?? new Date()).toISOString();
    // The stream has no copy of what the agent was asked, so the first line holds it.
    const header = { type: 'relay_call', callId: call.callId, startedAt, model: call.definition.model, prompt: call.prompt };
    save(JSON.stringify(header));
    try {
      return await this.record({ ...call, transcript: save });
    } finally {
      await writing;
    }
  }

  /** Runs one agent, records what it does, and returns its result. */
  private async record(call: AgentCall): Promise<AgentResult | null> {
    const { callId, role, taskId } = call;
    const agent = call.agentId;
    const signal = this.abort.signal;
    let result: AgentResult | null = null;
    for await (const event of this.deps.runner.run(call, signal)) {
      if (signal.aborted) return null;
      if (event.type === 'result') {
        result = AgentResultSchema.parse(event.result);
        break;
      }
      if (event.type === 'tool_used') {
        await this.emit({
          type: 'tool_used', agent, taskId,
          payload: { callId, tool: event.tool, summary: event.summary },
        });
      } else if (event.type === 'tool_blocked') {
        // AC-5, AC-22: every block is logged, and the run carries on.
        await this.emit({
          type: 'error', agent, taskId,
          payload: {
            kind: 'tool_blocked', message: `Blocked ${event.tool}: ${event.reason}`,
            errors: event.summary ? [event.summary] : [], source: null,
          },
        });
      } else if (event.type === 'message') {
        await this.emit({
          type: 'message', agent, taskId,
          payload: { callId, kind: 'text', text: event.text, question: null },
        });
      } else {
        const { costUsd, inputTokens, outputTokens } = event;
        await this.emit({
          type: 'cost_update', agent, taskId,
          payload: { callId, role, costUsd, inputTokens, outputTokens },
        });
      }
    }
    if (!signal.aborted && result?.kind !== RESULT_KIND[role]) {
      throw new Error(`expected a ${RESULT_KIND[role]} result, got ${result?.kind ?? 'none'}`);
    }
    return result;
  }

  /** D68: a patch for the dashboard. It is only for looking at, so a failure doesn't stop the run. */
  private async saveDiff(call: AgentCall, read: () => Promise<string>): Promise<void> {
    try {
      const patch = await read();
      if (!patch) return;
      const text = patch.length > MAX_SAVED_PATCH_CHARS
        ? `${patch.slice(0, MAX_SAVED_PATCH_CHARS)}\n(The patch was cut short.)\n`
        : patch;
      const name = `${call.role}-${call.taskId}-${call.attempt}.patch`;
      await this.deps.store.writeText(join(this.log.runDir, 'diffs', name), text);
    } catch {
      // The dashboard says there is no diff for this block.
    }
  }

  /** Opens the task's worktree and gives the agent what it can only read from inside it. */
  private async enterTree(workspace: Workspace, call: AgentCall): Promise<void> {
    const { targetDir, runId, agentSpecPath, claudeMd, tasks } = this.state;
    const taskId = call.taskId!;
    await this.locked(async () => {
      await workspace.prepare(targetDir);
      await workspace.openTask(targetDir, taskId, runId);
    });
    const { store } = this.deps;
    await store.writeText(call.input.specPath, (await store.readText(agentSpecPath)) ?? '');
    const rules = call.input.projectRules;
    if (claudeMd && rules && (await store.readText(rules)) === null) {
      await store.writeText(rules, (await store.readText(join(targetDir, 'CLAUDE.md'))) ?? '');
    }
    // D64: after a failed integration the Builder works against the current code.
    if (call.role === 'builder' && tasks[taskId]?.history.some((r) => r.by === 'integrator')) {
      const { conflicts } = await this.locked(() => workspace.updateTask(targetDir, taskId));
      if (conflicts.length > 0) call.input.conflicts = conflicts;
    }
    if (call.role === 'reviewer') {
      call.input.diff = await this.diffFor(workspace, taskId);
      await this.saveDiff(call, async () => call.input.diff!.patch);
    }
    call.prompt = buildPrompt(call.input);
  }

  private async consume(call: AgentCall): Promise<void> {
    const { callId, role, taskId } = call;
    const agent = call.agentId;
    const signal = this.abort.signal;
    // Only a real run has a workspace and task folders.
    const workspace = this.treeFor(role, taskId) ? this.deps.workspace : undefined;
    try {
      if (workspace) await this.enterTree(workspace, call);
      let result = await this.collect(call);
      if (signal.aborted || !result) return;
      if (result.kind === 'questions') result = await this.limitQuestions(call, result);
      const changed = workspace && (role === 'builder' || role === 'tester')
        ? await this.commit(workspace, call)
        : true;
      const unchanged = changed
        ? {}
        : { unchanged: true as const, ...(this.mayRetest(taskId!) ? { retest: true as const } : {}) };
      await this.emit({ type: 'agent_finished', agent, taskId, payload: { callId, role, result, ...unchanged } });
    } catch (error) {
      throw new AgentFailure(agent, taskId, error);
    }
  }

  /**
   * D63: merge without committing, check the result, then commit or abandon. A merge is never
   * left half done, whatever goes wrong (AC-24).
   */
  private async integrate(call: AgentCall): Promise<void> {
    const { callId, role } = call;
    const taskId = call.taskId!;
    const agent = call.agentId;
    const signal = this.abort.signal;
    const workspace = this.deps.workspace!;
    const { targetDir, runId, config } = this.state;
    let open = false;
    try {
      await this.locked(() => workspace.prepare(targetDir));
      const start = await this.locked(() => workspace.startMerge(targetDir, taskId, runId));
      let failure: string | null = null;
      let done = 'already merged';
      if (start.status !== 'already') {
        open = true;
        const conflicts = start.status === 'conflict' ? start.files : [];
        if (conflicts.length > 0) failure = await this.resolveConflicts(workspace, call, conflicts);
        if (signal.aborted) return;
        if (failure === null) {
          const check = await this.deps.checks!.run(targetDir, config.commands, signal);
          if (signal.aborted) return;
          if (!check.ok) failure = `The checks failed on the merged code:\n${check.output}`;
          else done = check.output;
        }
        if (failure === null) {
          const title = call.input.task?.title ?? 'task';
          const message = `Merge ${taskId}: ${title}\n\nRelay-Task: ${taskId}\nRelay-Merge: ${runId} ${taskId}`;
          const sha = await this.locked(() => workspace.commitMerge(targetDir, message, conflicts));
          await this.saveDiff(call, () => workspace.diffOfCommit(targetDir, sha));
        } else {
          await this.locked(() => workspace.abortMerge(targetDir));
        }
        open = false;
      }
      if (failure === null) await this.locked(() => workspace.closeTask(targetDir, taskId));
      const result: AgentResult = { kind: 'integrate', merged: failure === null, output: failure ?? done };
      await this.emit({ type: 'agent_finished', agent, taskId, payload: { callId, role, result } });
    } catch (error) {
      throw new AgentFailure(agent, taskId, error);
    } finally {
      // The first problem is the one worth reporting, so a failed clean-up is left for resume.
      if (open) await this.locked(() => workspace.abortMerge(targetDir)).catch(() => {});
    }
  }

  /** D65: returns null once the conflicts are resolved, or why they are not. */
  private async resolveConflicts(workspace: Workspace, call: AgentCall, files: string[]): Promise<string | null> {
    const list = files.join(', ');
    await this.emit({
      type: 'message', agent: 'engine', taskId: call.taskId,
      payload: {
        callId: call.callId, kind: 'note', question: null,
        text: `Merging ${call.taskId} hit a conflict in ${list}. Calling the Integrator agent.`,
      },
    });
    const input: AgentInput = { ...call.input, conflicts: files };
    const result = await this.collect({ ...call, input, prompt: buildPrompt(input), editable: files });
    if (!result || result.kind !== 'integrate') return `The conflict in ${list} was not resolved`;
    if (!result.merged) return `The Integrator could not resolve the conflict in ${list}: ${result.output}`;
    const left = await workspace.conflictsLeft(this.state.targetDir, files);
    return left.length > 0 ? `Conflict markers are still in ${left.join(', ')}` : null;
  }

  /** D81: only a Tester failure, only once, and only when testing is what follows a build. */
  private mayRetest(taskId: string): boolean {
    const { tasks, config } = this.state;
    const task = tasks[taskId];
    const next = config.stageOrder[config.stageOrder.indexOf('build') + 1];
    return task?.history.at(-1)?.by === 'tester' && !task.retested && next === 'test';
  }

  /**
   * D39: committed before agent_finished, so a finished build always has its commit.
   * Returns false if a Builder sent back for rework changed nothing (D74).
   */
  private async commit(workspace: Workspace, call: AgentCall): Promise<boolean> {
    const conflicts = call.input.conflicts ?? [];
    if (conflicts.length > 0) {
      const left = await workspace.conflictsLeft(call.cwd, conflicts);
      if (left.length > 0) throw new Error(`The Builder left conflict markers in ${left.join(', ')}`);
    }
    const marker = `Relay-Call: ${this.state.runId} ${call.callId}`;
    const title = call.input.task?.title ?? 'build';
    const subject = call.role === 'tester' ? `${call.taskId}: tests for ${title}` : `${call.taskId}: ${title}`;
    const message = `${subject}\n\nRelay-Task: ${call.taskId}\n${marker}`;
    const branch = taskBranch(call.taskId!);
    const sha = await this.locked(() => workspace.commitAll(call.cwd, message, marker, branch));
    // A Tester may find the tests it needs already exist. A Builder that changes nothing has failed (D39).
    if (!sha && call.role === 'tester') return true;
    if (!sha && (this.state.tasks[call.taskId!]?.history.length ?? 0) > 0) return false;
    if (!sha) throw new Error('The Builder changed nothing, so there is nothing to commit');
    await this.saveDiff(call, () => workspace.diffOfCommit(call.cwd, sha));
    await this.emit({
      type: 'message', agent: 'engine', taskId: call.taskId,
      payload: {
        callId: call.callId, kind: 'note', question: null,
        text: `Committed ${sha.slice(0, 7)} on ${branch}`,
      },
    });
    return true;
  }

  /** D21: extra questions are dropped, and the log says so. */
  private async limitQuestions(call: AgentCall, result: Extract<AgentResult, { kind: 'questions' }>) {
    const limit = this.state.config.maxQuestions;
    const extra = result.questions.length - limit;
    if (extra <= 0) return result;
    await this.emit({
      type: 'message', agent: 'engine', taskId: null,
      payload: {
        callId: call.callId, kind: 'note', question: null,
        text: `The Analyst asked ${result.questions.length} questions. The limit is ${limit}, so Relay dropped ${extra}.`,
      },
    });
    return { ...result, questions: result.questions.slice(0, limit) };
  }

  private async saveAnswers(): Promise<void> {
    const sections = this.state.analysis.answers.map((a) => `## ${a.question}\n\n${a.answer}\n`);
    const content = sections.length > 0 ? `# Answers\n\n${sections.join('\n')}` : '';
    const path = join(this.state.targetDir, '.relay', 'answers.md');
    await this.deps.store.writeText(path, content);
    await this.emit({
      type: 'message', agent: 'engine', taskId: null,
      payload: { callId: null, kind: 'answers_saved', text: path, question: null },
    });
  }

  private planInvalid(source: 'planner' | 'reload', errors: string[]): Promise<void> {
    return this.emit({
      type: 'error', agent: 'engine', taskId: null,
      payload: { kind: 'plan_invalid', message: 'The task graph was rejected', errors, source },
    });
  }

  private async validatePlan(): Promise<void> {
    const { pending } = this.state.planning;
    if (!pending) return;
    const result = validateTaskGraph(pending.graph, this.state.criteria);
    if (!result.ok) return this.planInvalid('planner', result.errors);

    // Written before the event, so that an accepted plan always has its files.
    const dir = planDirOf(this.state.targetDir);
    await this.deps.store.writeText(join(dir, 'tasks.json'), `${JSON.stringify(result.graph, null, 2)}\n`);
    await this.deps.store.writeText(join(dir, 'PLAN.md'), pending.planMarkdown);
    await this.emit({
      type: 'plan_accepted', agent: 'engine', taskId: null,
      payload: { graph: result.graph, planMarkdown: pending.planMarkdown, source: 'planner' },
    });
  }

  /** D15: reads the operator's edit of tasks.json. The file is never overwritten here. */
  private async reloadPlan(): Promise<void> {
    const path = join(planDirOf(this.state.targetDir), 'tasks.json');
    const text = await this.deps.store.readText(path);
    if (text === null) return this.planInvalid('reload', [`${path} was not found`]);
    let edited: unknown;
    try {
      edited = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (error) {
      return this.planInvalid('reload', [`${path} is not valid JSON: ${(error as Error).message}`]);
    }
    const result = validateTaskGraph(edited, this.state.criteria);
    if (!result.ok) return this.planInvalid('reload', result.errors);
    await this.emit({
      type: 'plan_accepted', agent: 'engine', taskId: null,
      payload: { graph: result.graph, planMarkdown: this.state.planning.planMarkdown, source: 'reload' },
    });
  }

  /** What tasks.json holds, if it differs from the accepted plan. Spacing doesn't count. */
  private async unusedEdit(): Promise<string | null> {
    const text = await this.deps.store.readText(join(planDirOf(this.state.targetDir), 'tasks.json'));
    try {
      const edited: unknown = JSON.parse((text ?? '').replace(/^\uFEFF/, ''));
      if (isDeepStrictEqual(edited, this.state.planning.graph)) return null;
    } catch {
      // A file that can't be read also differs.
    }
    return text ?? '(missing)';
  }

  /** D37: approving an edit that was never reloaded warns, then asks again. */
  private async reviewPlan(signal: AbortSignal): Promise<'approve' | 'reject' | 'reload'> {
    let warnedAbout: string | null = null;
    for (;;) {
      const { graph, planMarkdown, reloadErrors } = this.state.planning;
      const decision = await this.deps.operator.reviewPlan(
        {
          graph: graph!, planMarkdown, errors: reloadErrors,
          planDir: planDirOf(this.state.targetDir), unusedEdit: warnedAbout !== null,
        },
        signal,
      );
      if (decision !== 'approve') return decision;
      const edit = await this.unusedEdit();
      if (edit === null || edit === warnedAbout) return decision;
      warnedAbout = edit;
      await this.emit({
        type: 'message', agent: 'engine', taskId: null,
        payload: {
          callId: null, kind: 'note', question: null,
          text: 'tasks.json was changed but not reloaded, so approving would ignore the change',
        },
      });
    }
  }

  /** Fills in what each task changed, if there is Git to ask. A diff that can't be read is left out. */
  private async addDiffStats(summary: ReturnType<typeof finalSummary>): Promise<void> {
    const workspace = this.deps.workspace;
    if (!workspace) return;
    for (const task of summary.tasks) {
      try {
        task.diff = (await workspace.diffFor(this.state.targetDir, task.id)).summary || null;
      } catch {
        task.diff = null;
      }
    }
  }

  private async ask(action: PromptAction): Promise<void> {
    const operator = this.deps.operator;
    const state = this.state;

    const signal = this.abort.signal;
    if (action.kind === 'ask_question') {
      const questions = state.analysis.questions ?? [];
      const question = questions[action.index] as string;
      const view = { question, index: action.index, total: questions.length };
      const answer = await operator.askQuestion(view, signal);
      await this.emit({
        type: 'message', agent: 'operator', taskId: null,
        payload: { callId: null, kind: 'answer', text: answer, question },
      });
    } else if (action.kind === 'ask_plan_gate') {
      const decision = await this.reviewPlan(signal);
      await this.emit(gateDraft({ gate: 'plan', decision }));
      if (decision === 'reload' && !this.closed) await this.reloadPlan();
    } else if (action.kind === 'ask_needs_human') {
      const task = state.tasks[action.taskId]!;
      const canRetry = !task.retryUsed;
      const view = { taskId: task.id, title: task.title, history: task.history, canRetry };
      const decision = await operator.resolveNeedsHuman(view, signal);
      if (decision.action === 'retry' && !canRetry) {
        throw new Error(`Retry is not available for ${task.id}: it has already been used`);
      }
      const note = decision.action === 'retry' ? decision.note : null;
      await this.emit(gateDraft({ gate: 'needs_human', decision: decision.action, note }, 'operator', task.id));
    } else {
      const summary = finalSummary(state);
      await this.addDiffStats(summary);
      const decision = await operator.reviewFinal(summary, signal);
      const { needsHuman, blocked } = summary;
      await this.emit(gateDraft({ gate: 'final', decision, needsHuman, blocked }));
    }
  }
}

function loadRequiredAgents(relayRoot: string, targetDir: string) {
  const agents = loadAgents({ relayRoot, targetDir });
  const missing = AgentRoleSchema.options.filter((role) => !agents[role]);
  if (missing.length > 0) throw new Error(`Missing agent definitions: ${missing.join(', ')}`);
  return agents;
}

type Settled = 'resumed' | 'stopped' | 'left';

async function append(log: RunLog, deps: EngineDeps, draft: Draft): Promise<void> {
  const event = { ts: (deps.clock?.() ?? new Date()).toISOString(), ...draft } as RelayEvent;
  await log.append(event);
  deps.onEvent?.(event);
}

function budgetView(state: RunState, cap: BudgetView['cap']): BudgetView {
  const { budget } = state.config;
  const limit = cap === 'run' ? budget.maxUsdPerRun : cap === 'call_usd' ? budget.maxUsdPerCall : budget.maxTurnsPerCall;
  return { cap, reason: state.message ?? '', spentUsd: state.cost.totalUsd, limit, canContinue: cap !== 'run' };
}

/** AC-24, D56: a run paused at a cap asks the operator to continue, raise the cap or stop. */
async function settleBudget(log: RunLog, deps: EngineDeps): Promise<Settled> {
  const { state } = log;
  const ask = deps.operator.resolveBudget?.bind(deps.operator);
  if (state.status !== 'paused' || state.pause?.kind !== 'budget' || !ask) return 'left';
  const view = budgetView(state, state.pause.cap ?? 'run');
  let decision;
  try {
    decision = await ask(view, deps.signal);
  } catch (error) {
    if (deps.signal?.aborted) throw new InterruptedError(state.runId);
    throw error;
  }
  const note = (text: string) =>
    append(log, deps, {
      type: 'message', agent: 'operator', taskId: null,
      payload: { callId: null, kind: 'note', question: null, text },
    });

  if (decision.action === 'stop') {
    await note('The operator chose to stop at the budget limit');
    await append(log, deps, {
      type: 'run_finished', agent: 'engine', taskId: null,
      payload: { outcome: 'stopped', message: `The operator stopped the run at the budget limit: ${view.reason}` },
    });
    return 'stopped';
  }
  if (decision.action === 'continue') {
    if (!view.canContinue) {
      throw new Error('The run cap is still reached, so the run cannot just continue. Raise the cap or stop.');
    }
    await note('The operator chose to continue');
    await append(log, deps, { type: 'run_resumed', agent: 'engine', taskId: null, payload: {} });
    return 'resumed';
  }

  const unit = view.cap === 'call_turns' ? 'turns' : 'usd';
  const value = decision[unit];
  if (value === undefined) {
    const need = unit === 'turns' ? 'a number of turns' : 'a dollar amount';
    throw new Error(`This cap is in ${unit === 'turns' ? 'turns' : 'dollars'}, so the raise needs ${need}`);
  }
  const floor = view.cap === 'run' ? Math.max(view.limit, view.spentUsd) : view.limit;
  if (value <= floor) {
    const shown = unit === 'turns' ? String(floor) : `$${floor.toFixed(2)}`;
    throw new Error(`The new cap must be above ${shown}`);
  }
  const what = { run: 'run cap', call_usd: 'cost cap for each call', call_turns: 'turn cap for each call' }[view.cap];
  await note(`The operator raised the ${what} to ${unit === 'turns' ? value : `$${value.toFixed(2)}`}`);
  const raise = view.cap === 'run' ? { runUsd: value } : view.cap === 'call_usd' ? { callUsd: value } : { callTurns: value };
  await append(log, deps, { type: 'run_resumed', agent: 'engine', taskId: null, payload: { raise } });
  return 'resumed';
}

async function execute(log: RunLog, deps: EngineDeps, agents: Record<string, AgentDefinition>): Promise<RunResult> {
  for (;;) {
    await new Execution(log, deps, agents).drive();
    // Written before the question, so the operator's report is up to date while it waits.
    await writeReport(log, deps);
    const settled = await settleBudget(log, deps);
    if (settled === 'stopped') await writeReport(log, deps);
    if (settled !== 'resumed') break;
  }
  const state = log.state;
  return {
    runId: state.runId,
    runDir: log.runDir,
    outcome: state.status === 'paused' ? 'paused' : state.outcome!,
    state,
  };
}

async function writeReport(log: RunLog, deps: EngineDeps): Promise<void> {
  const text = (await deps.store.readText(join(log.runDir, EVENTS_FILE))) ?? '';
  await deps.store.writeText(join(log.runDir, 'REPORT.md'), buildReport(parseEventLog(text).events));
}

function defaultRunId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${stamp}-${randomBytes(2).toString('hex')}`;
}

export interface StartOptions {
  specPath: string;
  targetDir: string;
  demo?: boolean;
  /** first_task is a real run in Phase 2: one build at a time, stopping after the first (D33). */
  scope?: 'all' | 'first_task';
  cliVersion?: string;
}

function workspaceFor(deps: EngineDeps): Workspace {
  if (!deps.workspace) throw new Error('A real run needs a Git workspace');
  return deps.workspace;
}

export async function startRun(options: StartOptions, deps: EngineDeps): Promise<RunResult> {
  const targetDir = resolve(options.targetDir);
  const specPath = resolve(options.specPath);
  const scope = options.scope ?? 'all';

  // Everything that can be wrong with the inputs is checked before anything is written.
  const spec = await deps.store.readText(specPath);
  if (spec === null) throw new Error(`Spec not found: ${specPath}`);
  const criteria = extractAcceptanceCriteria(spec);
  const loaded = loadConfig({ relayRoot: deps.relayRoot, targetDir });
  // A real run has a workspace. It builds one task at a time until worktrees exist (D57).
  const real = scope === 'first_task' || deps.workspace !== undefined;
  // Only the one-task trial is held to one at a time (D60).
  const config = scope === 'first_task' ? { ...loaded, maxParallel: 1 } : loaded;
  const agents = loadRequiredAgents(deps.relayRoot, targetDir);
  const workspace = real ? workspaceFor(deps) : null;
  if (real && scope === 'all' && !deps.checks) throw new Error('A full real run needs the checks that run on each merge');
  await workspace?.checkStartable(targetDir);

  const now = deps.clock?.() ?? new Date();
  const runId = deps.newRunId?.() ?? defaultRunId(now);
  const runDir = runDirOf(targetDir, runId);
  if ((await deps.store.readText(join(runDir, EVENTS_FILE))) !== null) {
    throw new Error(`Run ${runId} already exists in ${runDir}`);
  }

  await workspace?.hideRelayFolder(targetDir);
  // D40: a copy that stays the same for the whole run, in a place every agent can read.
  const agentSpecPath = join(runDir, 'spec.md');
  await deps.store.writeText(agentSpecPath, spec);
  const claudeMd = (await deps.store.readText(join(targetDir, 'CLAUDE.md'))) !== null;

  const log = new RunLog(deps.store, runDir);
  await log.append({
    ts: now.toISOString(), agent: 'engine', taskId: null, type: 'run_started',
    payload: {
      runId, specPath, targetDir, demo: options.demo ?? false, scope,
      cliVersion: options.cliVersion ?? null, agentSpecPath, claudeMd, integrate: real ? 'relay' : 'run',
      criteria, config,
    },
  });
  return execute(log, deps, agents);
}

/**
 * Carries on from events.jsonl alone. The run keeps the settings it started with, and any
 * agent call that never finished runs again.
 */
export async function resumeRun(
  options: { targetDir: string; runId: string },
  deps: EngineDeps,
): Promise<RunResult> {
  const targetDir = resolve(options.targetDir);
  const runDir = runDirOf(targetDir, options.runId);
  const saved = await readRunState(deps.store, runDir);
  const agents = loadRequiredAgents(deps.relayRoot, targetDir);
  // Checked before the log is touched, so a refusal changes nothing.
  if (deps.workspace && saved.status !== 'finished') {
    await deps.workspace.checkResumable(targetDir, { builderStarted: saved.builderStarted });
  } else if (saved.scope === 'first_task' && saved.status !== 'finished') {
    await workspaceFor(deps).checkResumable(targetDir, { builderStarted: saved.builderStarted });
  }

  const log = await RunLog.open(deps.store, runDir);
  // A run that paused at a cap asks what to do before anything runs again (D56).
  const settled = log.state.status === 'paused' ? await settleBudget(log, deps) : 'left';
  if (settled === 'left' && log.state.status !== 'finished') {
    const ts = (deps.clock?.() ?? new Date()).toISOString();
    await log.append({ ts, agent: 'engine', taskId: null, type: 'run_resumed', payload: {} });
  }
  return execute(log, deps, agents);
}

/** A run's state, read from its events without changing anything. */
export async function readRunState(store: Store, runDir: string): Promise<RunState> {
  const path = join(runDir, EVENTS_FILE);
  const { events } = parseEventLog((await store.readText(path)) ?? '');
  if (events.length === 0) throw new Error(`No events to resume from in ${path}`);
  return replay(events);
}
