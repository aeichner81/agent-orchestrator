import type { RelayConfig, TaskStage } from '../config/config.js';
import type { Task, TaskGraph } from '../graph/schema.js';
import type { AgentResult, AgentRole } from '../runners/types.js';
import type { EventOf, RelayEvent, RunOutcome, TaskStatus } from './types.js';

export const STAGE_STATUS: Record<TaskStage, TaskStatus> = {
  build: 'building',
  test: 'testing',
  review: 'in_review',
  integrate: 'integrating',
};

export const STAGE_ROLE: Record<TaskStage, AgentRole> = {
  build: 'builder',
  test: 'tester',
  review: 'reviewer',
  integrate: 'integrator',
};

export const stageOfStatus = (status: TaskStatus): TaskStage | null =>
  (Object.keys(STAGE_STATUS) as TaskStage[]).find((s) => STAGE_STATUS[s] === status) ?? null;

export const agentId = (role: AgentRole, taskId: string | null) =>
  taskId === null ? role : `${role}:${taskId}`;

export const attemptKey = (role: AgentRole, taskId: string | null) => agentId(role, taskId);

type TestResult = Extract<AgentResult, { kind: 'test' | 'review' | 'integrate' }>;

export interface HandoffStep {
  from: string;
  to: string;
  reason: string;
  rejection: boolean;
  details: string[];
  next: TaskStatus;
}

/**
 * What a task needs next. Keeping this in the state, and not in the engine's memory, means a
 * run that is killed between two related events carries on correctly when it is resumed.
 */
export type TaskStep =
  | { kind: 'none' }
  | { kind: 'call'; stage: TaskStage }
  | { kind: 'verdict'; stage: 'test' | 'review'; callId: string; result: TestResult }
  | { kind: 'merge'; callId: string; result: TestResult }
  | { kind: 'handoff'; handoff: HandoffStep }
  | { kind: 'advance'; to: TaskStatus }
  /** Built in a one-task run, which ends here (D33). */
  | { kind: 'built' };

export interface Rejection {
  by: 'builder' | 'tester' | 'reviewer' | 'integrator';
  round: number;
  details: string[];
}

export interface TaskState {
  id: string;
  title: string;
  dependsOn: string[];
  status: TaskStatus;
  step: TaskStep;
  /** Rejections that count towards maxReviewRounds. An operator retry resets this. */
  rejections: number;
  /** Every rejection, including the ones from before a retry. */
  history: Rejection[];
  feedback: string[];
  retryUsed: boolean;
  skipped: boolean;
  /** D81: whether the one re-test has been used. An operator retry resets this. */
  retested: boolean;
  /** What the re-testing Tester is told, until its verdict. */
  retest: string | null;
  /** What the Tester last reported, for the Gate 2 summary (AC-20). */
  lastTest: { passed: boolean; report: string } | null;
}

/** Everything about a run. This is what run.json holds. */
export interface RunState {
  runId: string;
  status: 'running' | 'paused' | 'finished';
  outcome: RunOutcome | null;
  message: string | null;
  specPath: string;
  targetDir: string;
  demo: boolean;
  scope: 'all' | 'first_task';
  cliVersion: string | null;
  agentSpecPath: string;
  claudeMd: boolean;
  integrate: 'run' | 'skip' | 'relay';
  /** Why the run is paused, while it is (D32, D56). */
  pause: { kind: 'budget' | 'agent_failed' | 'rate_limit'; cap: 'run' | 'call_usd' | 'call_turns' | null } | null;
  /** Call caps the operator raised. They replace the agent files' own limits (D56). */
  raised: { callUsd: number | null; callTurns: number | null };
  /** Whether any Builder has run, so the target may hold unfinished work (D43). */
  builderStarted: boolean;
  criteria: string[];
  config: RelayConfig;
  startedAt: string;
  updatedAt: string;
  analysis: {
    questions: string[] | null;
    answers: Array<{ question: string; answer: string }>;
    saved: boolean;
  };
  planning: {
    attempts: number;
    pending: { callId: string; graph: unknown; planMarkdown: string } | null;
    errors: string[];
    reloadErrors: string[];
    graph: TaskGraph | null;
    planMarkdown: string;
    gate: 'pending' | 'passed' | 'rejected';
  };
  tasks: Record<string, TaskState>;
  taskOrder: string[];
  finalGate: 'pending' | 'approve' | 'reject' | 'off';
  stopRequested: boolean;
  running: Record<string, { role: AgentRole; taskId: string | null }>;
  /** Completed calls per agent. */
  attempts: Record<string, number>;
  cost: {
    totalUsd: number;
    byAgent: Record<string, { usd: number; inputTokens: number; outputTokens: number }>;
  };
}

/** Rounds used by a task: the first try plus one for each rejection (D19). */
export const roundsOf = (task: TaskState) => task.history.length + 1;

function initialState(event: EventOf<'run_started'>): RunState {
  const { runId, specPath, targetDir, demo, criteria, config } = event.payload;
  const { scope, cliVersion, agentSpecPath, claudeMd } = event.payload;
  return {
    scope,
    cliVersion,
    agentSpecPath,
    claudeMd,
    integrate: event.payload.integrate ?? 'run',
    pause: null,
    raised: { callUsd: null, callTurns: null },
    builderStarted: false,
    runId,
    status: 'running',
    outcome: null,
    message: null,
    specPath,
    targetDir,
    demo,
    criteria,
    config,
    startedAt: event.ts,
    updatedAt: event.ts,
    analysis: { questions: null, answers: [], saved: false },
    planning: {
      attempts: 0,
      pending: null,
      errors: [],
      reloadErrors: [],
      graph: null,
      planMarkdown: '',
      gate: 'pending',
    },
    tasks: {},
    taskOrder: [],
    finalGate: 'pending',
    stopRequested: false,
    running: {},
    attempts: {},
    cost: { totalUsd: 0, byAgent: {} },
  };
}

function newTask(task: Task): TaskState {
  return {
    id: task.id,
    title: task.title,
    dependsOn: [...task.dependsOn],
    status: 'queued',
    step: { kind: 'none' },
    rejections: 0,
    history: [],
    feedback: [],
    retryUsed: false,
    skipped: false,
    retested: false,
    retest: null,
    lastTest: null,
  };
}

/** The handoff that follows a stage that succeeded. */
function forward(state: RunState, task: TaskState, stage: TaskStage): HandoffStep {
  const order = state.config.stageOrder;
  const nextStage = order[order.indexOf(stage) + 1];
  if (!nextStage) throw new Error(`No stage follows ${stage}`);
  if (nextStage === 'integrate' && state.integrate === 'skip') {
    // D51: before worktrees there is no task branch to merge, so the task is done once it is approved.
    return {
      from: agentId(STAGE_ROLE[stage], task.id),
      to: 'engine',
      reason: `${stage} finished, and integration is skipped until Phase 4`,
      rejection: false,
      details: [],
      next: 'done',
    };
  }
  const role = STAGE_ROLE[nextStage];
  return {
    from: agentId(STAGE_ROLE[stage], task.id),
    to: agentId(role, task.id),
    reason: `${stage} finished`,
    rejection: false,
    details: [],
    next: STAGE_STATUS[nextStage],
  };
}

const UNCHANGED = 'The Builder changed nothing';

export function describeRejection(rejection: Rejection): string {
  if (rejection.by === 'builder') {
    return `${UNCHANGED} (round ${rejection.round}):\n${rejection.details.join('\n')}`;
  }
  const points = rejection.details.map((point, i) => `${i + 1}. ${point}`).join('\n');
  if (rejection.by === 'integrator') {
    return `Integration failed (round ${rejection.round}):\n${rejection.details.join('\n')}`;
  }
  return rejection.by === 'tester'
    ? `Tester reported a failure (round ${rejection.round}):\n${rejection.details.join('\n')}`
    : `Reviewer requested changes (round ${rejection.round}):\n${points}`;
}

function onAgentFinished(state: RunState, event: EventOf<'agent_finished'>): void {
  const { callId, role, result } = event.payload;
  delete state.running[callId];
  const key = attemptKey(role, event.taskId);
  state.attempts[key] = (state.attempts[key] ?? 0) + 1;

  if (result.kind === 'questions') {
    state.analysis.questions = result.questions;
  } else if (result.kind === 'plan') {
    state.planning.attempts += 1;
    state.planning.pending = {
      callId,
      graph: result.graph ?? null,
      planMarkdown: result.planMarkdown,
    };
  } else {
    const task = taskFor(state, event.taskId);
    if (result.kind === 'build' && event.payload.retest) {
      // D81: the failure may have been wrong, so it is checked again and not counted twice.
      const failure = task.history.at(-1)!;
      task.retested = true;
      task.retest = `${describeRejection(failure)}\n\nThe Builder's explanation:\n${result.summary}`;
      const handoff = forward(state, task, 'build');
      task.step = { kind: 'handoff', handoff: { ...handoff, reason: 'nothing changed, so the Tester checks again' } };
    } else if (result.kind === 'build' && event.payload.unchanged) {
      // D74: what it was asked to fix still stands, so the next Builder is told that too.
      const asked = task.feedback.filter((entry) => !entry.startsWith(UNCHANGED));
      const rejection: Rejection = { by: 'builder', round: roundsOf(task), details: [result.summary] };
      sendBack(state, task, rejection, 'the Builder changed nothing');
      task.feedback = [...asked, ...task.feedback];
    } else if (result.kind === 'build' && state.scope === 'first_task') {
      task.step = { kind: 'built' };
    } else if (result.kind === 'build') {
      task.step = { kind: 'handoff', handoff: forward(state, task, 'build') };
    } else if (result.kind === 'integrate' && result.merged) {
      task.step = { kind: 'merge', callId, result };
    } else if (result.kind === 'integrate') {
      // AC-19: back to the Builder with the failure output.
      sendBack(state, task, { by: 'integrator', round: roundsOf(task), details: [result.output] }, 'integration failed');
    } else {
      task.step = { kind: 'verdict', stage: result.kind, callId, result };
    }
  }
}

function onVerdict(state: RunState, event: EventOf<'verdict'>): void {
  const task = taskFor(state, event.taskId);
  const { role, verdict, details, round } = event.payload;
  if (role === 'tester') {
    task.lastTest = { passed: verdict === 'pass', report: details.join('\n') };
    task.retest = null;
  }
  const stage: TaskStage = role === 'tester' ? 'test' : 'review';
  if (verdict === 'pass' || verdict === 'approve') {
    task.step = { kind: 'handoff', handoff: forward(state, task, stage) };
    return;
  }
  sendBack(state, task, { by: role, round, details }, verdict === 'fail' ? 'tests failed' : 'changes requested');
}

/** A rejection by the Tester, the Reviewer, integration or (D74) the Builder. One round counter (D19). */
function sendBack(state: RunState, task: TaskState, rejection: Rejection, why: string): void {
  task.history.push(rejection);
  task.rejections += 1;
  task.feedback = [describeRejection(rejection)];

  const exhausted = task.rejections > state.config.maxReviewRounds;
  task.step = {
    kind: 'handoff',
    handoff: {
      from: agentId(rejection.by, task.id),
      to: exhausted ? 'operator' : agentId('builder', task.id),
      reason: exhausted
        ? `rejected ${task.rejections} times, which is over the limit of ${state.config.maxReviewRounds}`
        : why,
      rejection: true,
      details: rejection.details,
      next: exhausted ? 'needs_human' : 'building',
    },
  };
}

function onGate(state: RunState, event: EventOf<'gate'>): void {
  const { gate, decision, note } = event.payload;
  if (gate === 'plan') {
    if (decision === 'approve' || decision === 'off') state.planning.gate = 'passed';
    if (decision === 'reject') state.planning.gate = 'rejected';
    if (decision === 'reload') state.planning.reloadErrors = [];
  } else if (gate === 'final') {
    if (decision === 'approve' || decision === 'reject' || decision === 'off') {
      state.finalGate = decision;
    }
  } else if (decision === 'stop') {
    state.stopRequested = true;
  } else {
    const task = taskFor(state, event.taskId);
    if (decision === 'skip') task.skipped = true;
    if (decision === 'retry') {
      task.retryUsed = true;
      task.rejections = 0;
      task.retested = false;
      if (note) task.feedback = [...task.feedback, `Note from the operator:\n${note}`];
      // Back to the queue, so the retry waits for a free slot like any other task.
      task.step = { kind: 'advance', to: 'queued' };
    }
  }
}

function taskFor(state: RunState, taskId: string | null): TaskState {
  const task = taskId === null ? undefined : state.tasks[taskId];
  if (!task) throw new Error(`Event for unknown task: ${taskId}`);
  return task;
}

function applyRaise(state: RunState, raise: EventOf<'run_resumed'>['payload']['raise']): void {
  if (!raise) return;
  if (raise.runUsd !== undefined) state.config.budget.maxUsdPerRun = raise.runUsd;
  if (raise.callUsd !== undefined) {
    state.config.budget.maxUsdPerCall = raise.callUsd;
    state.raised.callUsd = raise.callUsd;
  }
  if (raise.callTurns !== undefined) {
    state.config.budget.maxTurnsPerCall = raise.callTurns;
    state.raised.callTurns = raise.callTurns;
  }
}

function apply(state: RunState, event: RelayEvent): void {
  switch (event.type) {
    case 'run_started':
      throw new Error('run_started can only be the first event');
    case 'agent_started':
      state.running[event.payload.callId] = { role: event.payload.role, taskId: event.taskId };
      if (event.payload.role === 'builder') state.builderStarted = true;
      break;
    case 'agent_finished':
      onAgentFinished(state, event);
      break;
    case 'message':
      if (event.payload.kind === 'answer') {
        state.analysis.answers.push({
          question: event.payload.question ?? '',
          answer: event.payload.text,
        });
      }
      if (event.payload.kind === 'answers_saved') state.analysis.saved = true;
      break;
    case 'cost_update': {
      const { costUsd, inputTokens, outputTokens } = event.payload;
      const total = (state.cost.byAgent[event.agent] ??= {
        usd: 0,
        inputTokens: 0,
        outputTokens: 0,
      });
      total.usd += costUsd;
      total.inputTokens += inputTokens;
      total.outputTokens += outputTokens;
      state.cost.totalUsd += costUsd;
      break;
    }
    case 'error':
      if (event.payload.kind === 'plan_invalid') {
        if (event.payload.source === 'reload') {
          state.planning.reloadErrors = event.payload.errors;
        } else {
          state.planning.pending = null;
          state.planning.errors = event.payload.errors;
        }
      }
      break;
    case 'plan_accepted': {
      const { graph, planMarkdown } = event.payload;
      Object.assign(state.planning, { graph, planMarkdown, pending: null, reloadErrors: [] });
      state.tasks = Object.fromEntries(graph.tasks.map((t) => [t.id, newTask(t)]));
      state.taskOrder = graph.tasks.map((t) => t.id);
      break;
    }
    case 'gate':
      onGate(state, event);
      break;
    case 'task_status': {
      const task = taskFor(state, event.taskId);
      task.status = event.payload.status;
      const stage = stageOfStatus(task.status);
      task.step = stage ? { kind: 'call', stage } : { kind: 'none' };
      break;
    }
    case 'verdict':
      onVerdict(state, event);
      break;
    case 'handoff': {
      const task = taskFor(state, event.taskId);
      if (task.step.kind !== 'handoff') throw new Error(`Unexpected handoff for task ${task.id}`);
      task.step = { kind: 'advance', to: task.step.handoff.next };
      break;
    }
    case 'merge':
      taskFor(state, event.taskId).step = { kind: 'advance', to: 'done' };
      break;
    case 'run_paused':
      state.status = 'paused';
      state.message = event.payload.reason;
      state.pause = {
        kind: event.payload.kind,
        cap: event.payload.cap ?? (event.payload.kind === 'budget' ? 'run' : null),
      };
      break;
    case 'run_resumed':
      // Calls that were in progress when the run stopped never finished, so they run again.
      state.status = 'running';
      state.message = null;
      state.pause = null;
      state.running = {};
      applyRaise(state, event.payload.raise);
      break;
    case 'run_finished':
      state.status = 'finished';
      state.outcome = event.payload.outcome;
      state.message = event.payload.message;
      state.running = {};
      break;
    case 'tool_used':
      break;
  }
}

/** Pure: returns a new state and changes neither argument. */
export function reduce(state: RunState | null, event: RelayEvent): RunState {
  if (!state) {
    if (event.type !== 'run_started') {
      throw new Error(`A run must start with run_started, not ${event.type}`);
    }
    return initialState(structuredClone(event));
  }
  const next = structuredClone(state);
  apply(next, structuredClone(event));
  next.updatedAt = event.ts;
  return next;
}

export function replay(events: RelayEvent[]): RunState {
  let state: RunState | null = null;
  for (const event of events) state = reduce(state, event);
  if (!state) throw new Error('No events to replay');
  return state;
}
