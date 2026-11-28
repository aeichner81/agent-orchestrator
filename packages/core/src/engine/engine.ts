// Carries out what decide() asks for. All I/O goes through the ports in EngineDeps.
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { loadAgents, type AgentDefinition } from '../config/agents.js';
import { loadConfig } from '../config/config.js';
import { EVENTS_FILE, parseEventLog, RunLog } from '../events/log.js';
import { agentId, attemptKey, type RunState } from '../events/reducer.js';
import type { RelayEvent } from '../events/types.js';
import { extractAcceptanceCriteria } from '../graph/specCriteria.js';
import { validateTaskGraph } from '../graph/validate.js';
import { buildReport } from '../report/report.js';
import {
  AgentResultSchema, AgentRoleSchema, RESULT_KIND,
  type AgentCall, type AgentInput, type AgentResult, type AgentRole,
} from '../runners/types.js';
import { decide, finalSummary, gateDraft, type Action, type Draft } from './decide.js';
import type { EngineDeps, RunResult } from './ports.js';
import { buildPrompt, summarisePrompt } from './prompt.js';

export const planDirOf = (targetDir: string) => join(targetDir, '.relay', 'plan');
export const runDirOf = (targetDir: string, runId: string) => join(targetDir, '.relay', 'runs', runId);

class AgentFailure extends Error {
  constructor(
    readonly agent: string,
    readonly taskId: string | null,
    cause: unknown,
  ) {
    super(`${agent} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

type PromptAction = Extract<Action, { kind: `ask_${string}` }>;

class Execution {
  private readonly abort = new AbortController();
  private readonly calls = new Set<Promise<void>>();
  private prompt: Promise<void> | null = null;
  private failure: { error: unknown } | null = null;
  /** Set when the run ends, so that late results are ignored. */
  private closed = false;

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
    await this.log.append({ ts, ...draft } as RelayEvent);
  }

  async drive(): Promise<void> {
    try {
      while (this.state.status === 'running') {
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
        await Promise.race(waiting);
      }
    } finally {
      this.closed = true;
      this.abort.abort();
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
        reason: `The estimated cost of this run, $${spentUsd.toFixed(2)}, has reached its cap of $${capUsd.toFixed(2)}`,
        spentUsd, capUsd,
      },
    });
  }

  /** A failed agent ends the run. Anything else (such as Ctrl+C) leaves it resumable. */
  private async fail(error: unknown): Promise<void> {
    if (!(error instanceof AgentFailure)) throw error;
    await this.stopCalls();
    await this.emit({
      type: 'error', agent: error.agent, taskId: error.taskId,
      payload: { kind: 'agent_failed', message: error.message, errors: [], source: null },
    });
    await this.finish('failed', error.message);
  }

  private buildCall(role: AgentRole, taskId: string | null): AgentCall {
    const state = this.state;
    const definition = this.agents[role] as AgentDefinition;
    const task = state.planning.graph?.tasks.find((t) => t.id === taskId) ?? null;
    const attempt = (state.attempts[attemptKey(role, taskId)] ?? 0) + 1;
    const input: AgentInput = {
      specPath: state.specPath,
      task,
      answers: state.analysis.answers,
      feedback: role === 'builder' && taskId ? (state.tasks[taskId]?.feedback ?? []) : [],
      planErrors: role === 'planner' ? state.planning.errors : [],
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
      cwd: state.targetDir,
      limits: state.config.budget,
    };
  }

  private async startCall(role: AgentRole, taskId: string | null): Promise<void> {
    const call = this.buildCall(role, taskId);
    await this.emit({
      type: 'agent_started', agent: call.agentId, taskId,
      payload: {
        callId: call.callId, role, attempt: call.attempt, model: call.definition.model,
        promptSummary: summarisePrompt(role, call.input, call.attempt),
      },
    });
    const work: Promise<void> = this.track(this.consume(call), () => this.calls.delete(work));
    this.calls.add(work);
  }

  private async consume(call: AgentCall): Promise<void> {
    const { callId, role, taskId } = call;
    const agent = call.agentId;
    const signal = this.abort.signal;
    try {
      let result: AgentResult | null = null;
      for await (const event of this.deps.runner.run(call, signal)) {
        if (signal.aborted) return;
        if (event.type === 'result') {
          result = AgentResultSchema.parse(event.result);
          break;
        }
        if (event.type === 'tool_used') {
          await this.emit({
            type: 'tool_used', agent, taskId,
            payload: { callId, tool: event.tool, summary: event.summary },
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
      if (signal.aborted) return;
      if (result?.kind !== RESULT_KIND[role]) {
        throw new Error(`expected a ${RESULT_KIND[role]} result, got ${result?.kind ?? 'none'}`);
      }
      if (result.kind === 'questions') result = await this.limitQuestions(call, result);
      await this.emit({ type: 'agent_finished', agent, taskId, payload: { callId, role, result } });
    } catch (error) {
      throw new AgentFailure(agent, taskId, error);
    }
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

  private async ask(action: PromptAction): Promise<void> {
    const operator = this.deps.operator;
    const state = this.state;

    if (action.kind === 'ask_question') {
      const questions = state.analysis.questions ?? [];
      const question = questions[action.index] as string;
      const answer = await operator.askQuestion({ question, index: action.index, total: questions.length });
      await this.emit({
        type: 'message', agent: 'operator', taskId: null,
        payload: { callId: null, kind: 'answer', text: answer, question },
      });
    } else if (action.kind === 'ask_plan_gate') {
      const { graph, planMarkdown, reloadErrors } = state.planning;
      const decision = await operator.reviewPlan({
        graph: graph!, planMarkdown, errors: reloadErrors, planDir: planDirOf(state.targetDir),
      });
      await this.emit(gateDraft({ gate: 'plan', decision }));
      if (decision === 'reload' && !this.closed) await this.reloadPlan();
    } else if (action.kind === 'ask_needs_human') {
      const task = state.tasks[action.taskId]!;
      const canRetry = !task.retryUsed;
      const decision = await operator.resolveNeedsHuman({
        taskId: task.id, title: task.title, history: task.history, canRetry,
      });
      if (decision.action === 'retry' && !canRetry) {
        throw new Error(`Retry is not available for ${task.id}: it has already been used`);
      }
      const note = decision.action === 'retry' ? decision.note : null;
      await this.emit(gateDraft({ gate: 'needs_human', decision: decision.action, note }, 'operator', task.id));
    } else {
      const summary = finalSummary(state);
      const decision = await operator.reviewFinal(summary);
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

async function execute(log: RunLog, deps: EngineDeps, agents: Record<string, AgentDefinition>): Promise<RunResult> {
  await new Execution(log, deps, agents).drive();
  await writeReport(log, deps);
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

export async function startRun(
  options: { specPath: string; targetDir: string; demo?: boolean },
  deps: EngineDeps,
): Promise<RunResult> {
  const targetDir = resolve(options.targetDir);
  const specPath = resolve(options.specPath);

  // Everything that can be wrong with the inputs is checked before anything is written.
  const spec = await deps.store.readText(specPath);
  if (spec === null) throw new Error(`Spec not found: ${specPath}`);
  const criteria = extractAcceptanceCriteria(spec);
  const config = loadConfig({ relayRoot: deps.relayRoot, targetDir });
  const agents = loadRequiredAgents(deps.relayRoot, targetDir);

  const now = deps.clock?.() ?? new Date();
  const runId = deps.newRunId?.() ?? defaultRunId(now);
  const runDir = runDirOf(targetDir, runId);
  if ((await deps.store.readText(join(runDir, EVENTS_FILE))) !== null) {
    throw new Error(`Run ${runId} already exists in ${runDir}`);
  }

  const log = new RunLog(deps.store, runDir);
  await log.append({
    ts: now.toISOString(), agent: 'engine', taskId: null, type: 'run_started',
    payload: { runId, specPath, targetDir, demo: options.demo ?? false, criteria, config },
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
  const log = await RunLog.open(deps.store, runDirOf(targetDir, options.runId));
  const agents = loadRequiredAgents(deps.relayRoot, targetDir);
  if (log.state.status !== 'finished') {
    const ts = (deps.clock?.() ?? new Date()).toISOString();
    await log.append({ ts, agent: 'engine', taskId: null, type: 'run_resumed', payload: {} });
  }
  return execute(log, deps, agents);
}
