// What the dashboard shows, worked out from the events alone. Pure, so that replay (Phase 6) can
// give it the first part of a log. The run's state comes from the engine's own reducer.
import {
  reduce, roundsOf,
  type AgentRole, type RelayEvent, type RunState, type TaskStatus,
} from '@agent-relay/core/browser';

export interface Block {
  /** Unique, though a call that is run again keeps its call ID. */
  key: string;
  callId: string;
  lane: string;
  role: AgentRole;
  taskId: string | null;
  attempt: number;
  model: string;
  promptSummary: string;
  /** Columns in the swimlane view: one for each thing that happens, all the same width (D69). */
  start: number;
  end: number | null;
  status: 'running' | 'done' | 'failed' | 'interrupted';
  startedAt: string;
  durationMs: number | null;
  tools: Array<{ tool: string; summary: string }>;
  messages: string[];
  /** Stopped tool calls and failures. */
  problems: string[];
  verdict: { verdict: string; details: string[]; round: number } | null;
  costUsd: number;
  /** The patch file of this block, if its role has one (D68). */
  diffName: string | null;
}

export interface Lane {
  id: string;
  label: string;
}

export interface Arrow {
  from: { lane: string; step: number };
  to: { lane: string; step: number };
  rejection: boolean;
  label: string;
  details: string[];
}

export interface Card {
  id: string;
  title: string;
  rounds: number;
  skipped: boolean;
}

export interface Meters {
  status: RunState['status'] | 'waiting';
  outcome: string | null;
  message: string | null;
  demo: boolean;
  costUsd: number;
  capUsd: number | null;
  tokens: Array<{ agent: string; input: number; output: number; usd: number }>;
  startedAt: string | null;
  /** Null while the run is running. */
  endedAt: string | null;
  tasksDone: number;
  tasksTotal: number;
  resumeCommand: string | null;
}

export interface Model {
  run: { runId: string; targetDir: string } | null;
  lanes: Lane[];
  blocks: Block[];
  arrows: Arrow[];
  /** How many columns there are. */
  steps: number;
  board: Array<{ status: TaskStatus; title: string; cards: Card[] }>;
  meters: Meters;
}

const COLUMNS: Array<[TaskStatus, string]> = [
  ['queued', 'Queued'], ['building', 'Building'], ['testing', 'Testing'], ['in_review', 'In review'],
  ['integrating', 'Integrating'], ['done', 'Done'], ['needs_human', 'Needs human'],
];
const WITH_DIFF: ReadonlySet<AgentRole> = new Set(['builder', 'tester', 'reviewer', 'integrator']);

export const money = (usd: number) => `$${usd.toFixed(usd > 0 && usd < 0.1 ? 4 : 2)}`;

/** Paths inside the target, or one of its worktrees, are shown relative to it. */
export function shortPaths(text: string, targetDir: string): string {
  const escaped = targetDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const worktree = '(?:\\.relay[\\\\/]worktrees[\\\\/][A-Za-z0-9_-]+[\\\\/])?';
  return text.replace(new RegExp(`${escaped}[\\\\/]${worktree}`, 'g'), '');
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function laneLabel(id: string): string {
  const [role = id, taskId] = id.split(':');
  return taskId ? `${capital(role)} ${taskId}` : capital(role);
}

function board(state: RunState | null): Model['board'] {
  const tasks = state ? state.taskOrder.map((id) => state.tasks[id]!) : [];
  return COLUMNS.map(([status, title]) => ({
    status,
    title,
    cards: tasks
      .filter((t) => t.status === status)
      .map((t) => ({ id: t.id, title: t.title, rounds: roundsOf(t), skipped: t.skipped })),
  }));
}

function meters(state: RunState | null): Meters {
  if (!state) {
    return {
      status: 'waiting', outcome: null, message: null, demo: false, costUsd: 0, capUsd: null, tokens: [],
      startedAt: null, endedAt: null, tasksDone: 0, tasksTotal: 0, resumeCommand: null,
    };
  }
  const tasks = Object.values(state.tasks);
  return {
    status: state.status,
    outcome: state.outcome,
    message: state.message,
    demo: state.demo,
    costUsd: state.cost.totalUsd,
    capUsd: state.config.budget.maxUsdPerRun,
    tokens: Object.entries(state.cost.byAgent).map(([agent, total]) => ({
      agent, input: total.inputTokens, output: total.outputTokens, usd: total.usd,
    })),
    startedAt: state.startedAt,
    endedAt: state.status === 'running' ? null : state.updatedAt,
    tasksDone: tasks.filter((t) => t.status === 'done').length,
    tasksTotal: tasks.length,
    resumeCommand: state.status === 'paused' ? `relay resume ${state.runId} --repo "${state.targetDir}"` : null,
  };
}

export function buildModel(events: RelayEvent[]): Model {
  let state: RunState | null = null;
  const lanes = new Map<string, Lane>();
  const blocks: Block[] = [];
  const arrows: Arrow[] = [];
  /** Handoffs whose receiver has not started yet. */
  const waiting = new Map<string, Arrow[]>();
  let step = 0;

  const lane = (id: string) => {
    if (!lanes.has(id)) lanes.set(id, { id, label: laneLabel(id) });
  };
  const latest = (match: (block: Block) => boolean) => blocks.findLast(match);
  const byCall = (callId: string) => latest((b) => b.callId === callId);
  const finish = (block: Block, status: Block['status'], ts: string) => {
    block.status = status;
    block.end = ++step;
    block.durationMs = Date.parse(ts) - Date.parse(block.startedAt);
  };
  const stopRunning = (ts: string) => {
    for (const block of blocks) if (block.status === 'running') finish(block, 'interrupted', ts);
  };

  for (const event of events) {
    state = reduce(state, event);
    switch (event.type) {
      case 'agent_started': {
        const { callId, role, attempt, model, promptSummary } = event.payload;
        lane(event.agent);
        const block: Block = {
          key: `${callId}#${blocks.length}`, callId, lane: event.agent, role, taskId: event.taskId, attempt, model,
          promptSummary, start: ++step, end: null, status: 'running', startedAt: event.ts, durationMs: null,
          tools: [], messages: [], problems: [], verdict: null, costUsd: 0,
          diffName: WITH_DIFF.has(role) && event.taskId ? `${role}-${event.taskId}-${attempt}.patch` : null,
        };
        blocks.push(block);
        for (const arrow of waiting.get(event.agent) ?? []) arrow.to.step = block.start;
        waiting.delete(event.agent);
        break;
      }
      case 'agent_finished': {
        const block = byCall(event.payload.callId);
        if (block) finish(block, 'done', event.ts);
        break;
      }
      case 'tool_used':
        byCall(event.payload.callId)?.tools.push({ tool: event.payload.tool, summary: event.payload.summary });
        break;
      case 'message':
        if (event.payload.callId) byCall(event.payload.callId)?.messages.push(event.payload.text);
        break;
      case 'cost_update': {
        const block = byCall(event.payload.callId);
        if (block) block.costUsd += event.payload.costUsd;
        break;
      }
      case 'verdict': {
        const block = byCall(event.payload.callId);
        const { verdict, details, round } = event.payload;
        if (block) block.verdict = { verdict, details, round };
        break;
      }
      case 'error': {
        const block = latest((b) => b.lane === event.agent);
        if (!block || event.payload.kind === 'plan_invalid') break;
        block.problems.push(event.payload.message);
        if (event.payload.kind === 'agent_failed' && block.status === 'running') finish(block, 'failed', event.ts);
        break;
      }
      case 'handoff': {
        const { from, to, reason, rejection, details } = event.payload;
        lane(from);
        lane(to);
        const source = latest((b) => b.lane === from);
        step++;
        const arrow: Arrow = {
          from: { lane: from, step: source?.end ?? step },
          to: { lane: to, step },
          rejection,
          label: reason,
          details,
        };
        arrows.push(arrow);
        waiting.set(to, [...(waiting.get(to) ?? []), arrow]);
        break;
      }
      case 'run_paused':
      case 'run_resumed':
        stopRunning(event.ts);
        break;
      default:
        break;
    }
  }

  return {
    run: state ? { runId: state.runId, targetDir: state.targetDir } : null,
    lanes: [...lanes.values()],
    blocks,
    arrows,
    steps: step,
    board: board(state),
    meters: meters(state),
  };
}
