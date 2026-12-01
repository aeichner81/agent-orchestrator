// The workflow, as a pure function of the state (NFR-1). No I/O happens here.
import { agentId, roundsOf, STAGE_ROLE, STAGE_STATUS, type RunState, type TaskState } from '../events/reducer.js';
import type { RunOutcome, TaskStatus } from '../events/types.js';
import type { Payload, EventType } from '../events/types.js';
import type { AgentRole } from '../runners/types.js';
import { INTEGRATION_BRANCH } from '../git/workspace.js';
import { isBudgetUsedUp } from './budget.js';

/** D9: the Planner gets one first try and two retries. */
export const MAX_PLANNER_ATTEMPTS = 3;

export type Draft = {
  [T in EventType]: { type: T; agent: string; taskId: string | null; payload: Payload<T> };
}[EventType];

export type Action =
  | { kind: 'emit'; event: Draft }
  | { kind: 'save_answers' }
  | { kind: 'validate_plan' }
  | { kind: 'finish'; outcome: RunOutcome; message: string | null }
  | { kind: 'pause' }
  | { kind: 'call'; role: AgentRole; taskId: string | null }
  | { kind: 'ask_question'; index: number }
  | { kind: 'ask_plan_gate' }
  | { kind: 'ask_needs_human'; taskId: string }
  | { kind: 'ask_final_gate' };

const IDLE: ReadonlySet<TaskStatus> = new Set(['queued', 'done', 'needs_human']);

export const isInProgress = (task: TaskState) => !IDLE.has(task.status);

export const tasksOf = (state: RunState): TaskState[] =>
  state.taskOrder.map((id) => state.tasks[id] as TaskState);

export function finalSummary(state: RunState) {
  const tasks = tasksOf(state);
  return {
    tasks: tasks.map((t) => ({
      id: t.id, title: t.title, status: t.status, skipped: t.skipped, rounds: roundsOf(t),
      test: t.lastTest, diff: null as string | null,
    })),
    needsHuman: tasks.filter((t) => t.status === 'needs_human').map((t) => t.id),
    // Once nothing else can run, whatever is still queued is waiting on a Needs-human task (D11).
    blocked: tasks.filter((t) => t.status === 'queued').map((t) => t.id),
    costUsd: state.cost.totalUsd,
    // D50: Relay shows the command and the operator runs it. Only a real run has a branch to merge.
    mergeCommand: state.integrate === 'skip' ? `git merge ${INTEGRATION_BRANCH}` : null,
  };
}

export function gateDraft(
  payload: Pick<Payload<'gate'>, 'gate' | 'decision'> & Partial<Payload<'gate'>>,
  agent = 'operator',
  taskId: string | null = null,
): Draft {
  return {
    type: 'gate', agent, taskId,
    payload: { note: null, needsHuman: [], blocked: [], ...payload },
  };
}

const isRunning = (state: RunState, role: AgentRole, taskId: string | null = null) =>
  Object.values(state.running).some((c) => c.role === role && c.taskId === taskId);

const callUnlessRunning = (state: RunState, role: AgentRole): Action[] =>
  isRunning(state, role) ? [] : [{ kind: 'call', role, taskId: null }];

function analysis(state: RunState): Action[] | null {
  const { questions, answers, saved } = state.analysis;
  if (questions === null) return callUnlessRunning(state, 'analyst');
  if (answers.length < questions.length) return [{ kind: 'ask_question', index: answers.length }];
  if (!saved) return [{ kind: 'save_answers' }];
  return null;
}

function planning(state: RunState): Action[] | null {
  const { graph, pending, attempts, errors, gate } = state.planning;
  if (!graph) {
    if (pending) return [{ kind: 'validate_plan' }];
    if (attempts >= MAX_PLANNER_ATTEMPTS) {
      const message = `The Planner's plan was still invalid after ${MAX_PLANNER_ATTEMPTS - 1} retries:\n${errors.join('\n')}`;
      return [{ kind: 'finish', outcome: 'plan_invalid', message }];
    }
    return callUnlessRunning(state, 'planner');
  }
  if (gate === 'pending') {
    return state.config.gates.plan
      ? [{ kind: 'ask_plan_gate' }]
      : [{ kind: 'emit', event: gateDraft({ gate: 'plan', decision: 'off' }, 'engine') }];
  }
  return null;
}

/** The event that records the outcome of a step. At most one task step is applied at a time. */
function bookkeeping(task: TaskState): Action | null {
  const taskId = task.id;
  const step = task.step;
  switch (step.kind) {
    case 'verdict': {
      const role = STAGE_ROLE[step.stage] as 'tester' | 'reviewer';
      const { result } = step;
      let verdict: Payload<'verdict'>['verdict'];
      let details: string[];
      if (result.kind === 'test') {
        verdict = result.passed ? 'pass' : 'fail';
        details = [result.report];
      } else if (result.kind === 'review') {
        verdict = result.approved ? 'approve' : 'request_changes';
        details = result.points;
      } else {
        throw new Error(`No verdict can come from a ${result.kind} result`);
      }
      return {
        kind: 'emit',
        event: {
          type: 'verdict', agent: agentId(role, taskId), taskId,
          payload: { callId: step.callId, role, verdict, details, round: roundsOf(task) },
        },
      };
    }
    case 'merge': {
      if (step.result.kind === 'integrate' && !step.result.merged) {
        // D24: sending a failed integration back to the Builder (AC-19) arrives in Phase 4.
        const message = `Integration of ${taskId} failed, which is not supported until Phase 4: ${step.result.output}`;
        return { kind: 'finish', outcome: 'failed', message };
      }
      return {
        kind: 'emit',
        event: {
          type: 'merge', agent: agentId('integrator', taskId), taskId,
          payload: { callId: step.callId, branch: `relay/task-${taskId}`, into: 'relay/integration' },
        },
      };
    }
    case 'handoff': {
      const { from, to, reason, rejection, details } = step.handoff;
      const payload = { from, to, reason, rejection, details };
      return { kind: 'emit', event: { type: 'handoff', agent: 'engine', taskId, payload } };
    }
    case 'advance':
      return { kind: 'emit', event: statusDraft(taskId, step.to) };
    default:
      return null;
  }
}

const statusDraft = (taskId: string, status: TaskStatus): Draft => ({
  type: 'task_status', agent: 'engine', taskId, payload: { status },
});

function builtMessage(built: TaskState, tasks: TaskState[]): string {
  const waiting = tasks.filter((t) => t.id !== built.id).map((t) => t.id);
  return (
    `Built ${built.id} ("${built.title}") and committed it on relay/integration. ` +
    'It has not been tested or reviewed: those agents arrive in Phase 3. ' +
    `Not started: ${waiting.join(', ') || 'none'}.`
  );
}

function execution(state: RunState): Action[] {
  const tasks = tasksOf(state);

  const built = tasks.find((t) => t.step.kind === 'built');
  if (built) return [{ kind: 'finish', outcome: 'built_one_task', message: builtMessage(built, tasks) }];

  for (const task of tasks) {
    const action = bookkeeping(task);
    if (action) return [action];
  }

  const heldBack: Action[] = [];
  // D12: maxParallel limits tasks in progress, so it covers Builders, Testers and Reviewers.
  if (tasks.filter(isInProgress).length < state.config.maxParallel) {
    const next = tasks.find(
      (t) =>
        t.status === 'queued' &&
        t.dependsOn.every((id) => state.tasks[id]?.status === 'done'),
    );
    if (next && !isBudgetUsedUp(state)) {
      return [{ kind: 'emit', event: statusDraft(next.id, STAGE_STATUS.build) }];
    }
    // Starting a task leads straight to a call, so over budget it counts as a call held back.
    if (next) heldBack.push({ kind: 'call', role: 'builder', taskId: next.id });
  }

  const actions: Action[] = [...heldBack];
  // There is one integration branch, so merges take turns.
  let integrating = Object.values(state.running).some((c) => c.role === 'integrator');
  for (const task of tasks) {
    if (task.step.kind !== 'call') continue;
    const role = STAGE_ROLE[task.step.stage];
    if (isRunning(state, role, task.id)) continue;
    if (role === 'integrator') {
      if (integrating) continue;
      integrating = true;
    }
    actions.push({ kind: 'call', role, taskId: task.id });
  }

  const waiting = tasks.find((t) => t.status === 'needs_human' && !t.skipped && t.step.kind === 'none');
  if (waiting) actions.push({ kind: 'ask_needs_human', taskId: waiting.id });

  if (actions.length > 0 || tasks.some(isInProgress)) return actions;

  if (state.finalGate === 'pending') {
    if (state.config.gates.final) return [{ kind: 'ask_final_gate' }];
    const { needsHuman, blocked } = finalSummary(state);
    return [{ kind: 'emit', event: gateDraft({ gate: 'final', decision: 'off', needsHuman, blocked }, 'engine') }];
  }
  return [{ kind: 'finish', outcome: 'completed', message: null }];
}

/** Over budget, calls are held back. Once nothing else is left to do, the run pauses (D23). */
function withinBudget(state: RunState, actions: Action[]): Action[] {
  if (!isBudgetUsedUp(state)) return actions;
  const allowed = actions.filter((a) => a.kind !== 'call');
  if (allowed.length === actions.length || allowed.length > 0) return allowed;
  // Let the calls already in progress finish first.
  return Object.keys(state.running).length > 0 ? [] : [{ kind: 'pause' }];
}

/** Everything that could be done now. An empty list means: wait for something in progress. */
export function decide(state: RunState): Action[] {
  if (state.status === 'finished') return [];
  if (state.stopRequested) {
    return [{ kind: 'finish', outcome: 'stopped', message: 'The operator stopped the run' }];
  }
  if (state.planning.gate === 'rejected') {
    return [{ kind: 'finish', outcome: 'rejected', message: 'The operator rejected the plan' }];
  }
  return withinBudget(state, analysis(state) ?? planning(state) ?? execution(state));
}
