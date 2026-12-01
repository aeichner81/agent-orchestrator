// REPORT.md, built from the events alone (AC-28). Dollar figures are always labelled as estimates.
import { replay, roundsOf, type RunState, type TaskState } from '../events/reducer.js';
import type { EventOf, RelayEvent } from '../events/types.js';
import { INTEGRATION_BRANCH } from '../git/workspace.js';

const money = (usd: number) => `$${usd.toFixed(2)}`;
const cell = (text: string) => text.replaceAll('|', '\\|').replace(/\r?\n/g, ' ');
const row = (...cells: Array<string | number>) => `| ${cells.map((c) => cell(String(c))).join(' | ')} |`;
const table = (headings: string[], rows: string[]) =>
  [row(...headings), row(...headings.map(() => '---')), ...rows].join('\n');

function duration(from: string, to: string): string {
  const seconds = Math.round((Date.parse(to) - Date.parse(from)) / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** One timeline line, or null for the detail events that would drown it. */
function describe(event: RelayEvent): string | null {
  const task = event.taskId ? ` ${event.taskId}` : '';
  switch (event.type) {
    case 'run_started':
      return 'Run started';
    case 'agent_started':
      return `Started: ${event.payload.promptSummary}`;
    case 'agent_finished':
      return `Finished: ${event.payload.callId}`;
    case 'task_status':
      return `Task${task} is now ${event.payload.status.replace('_', ' ')}`;
    case 'verdict':
      return `Verdict on${task}: ${event.payload.verdict.replace('_', ' ')} (round ${event.payload.round})`;
    case 'handoff':
      return `Handoff: ${event.payload.from} to ${event.payload.to} (${event.payload.reason})`;
    case 'gate':
      return `Gate ${event.payload.gate.replace('_', ' ')}${task}: ${event.payload.decision}`;
    case 'plan_accepted':
      return `Plan accepted (from the ${event.payload.source})`;
    case 'merge':
      return `Merged ${event.payload.branch} into ${event.payload.into}`;
    case 'error':
      return `Error: ${event.payload.message}`;
    case 'message':
      return event.payload.kind === 'note' ? event.payload.text : null;
    case 'run_paused':
      return `Paused: ${event.payload.reason}`;
    case 'run_resumed':
      return 'Run resumed';
    case 'run_finished':
      return `Run finished: ${event.payload.outcome}`;
    case 'tool_used':
    case 'cost_update':
      return null;
  }
}

function summary(state: RunState, events: RelayEvent[]): string {
  const paused = events.filter((e): e is EventOf<'run_paused'> => e.type === 'run_paused').at(-1);
  const detail = state.status === 'paused' ? (paused?.payload.reason ?? null) : state.message;
  return [
    `# Relay run report: ${state.runId}`,
    '',
    `- Outcome: ${state.status === 'finished' ? state.outcome : state.status}`,
    ...(detail ? [`- Detail: ${cell(detail)}`] : []),
    `- Spec: ${state.specPath}`,
    `- Target: ${state.targetDir}`,
    `- Mode: ${state.demo ? 'demo (scripted agents, no API calls)' : 'real'}`,
    `- Started: ${state.startedAt}`,
    `- Duration: ${duration(state.startedAt, state.updatedAt)}`,
    `- Estimated cost: ${money(state.cost.totalUsd)}`,
    // D50: the work is on relay/integration and the operator decides about the merge.
    ...(state.integrate === 'skip' ? [`- Merge: \`git merge ${INTEGRATION_BRANCH}\` (Relay never merges or pushes)`] : []),
  ].join('\n');
}

function taskTable(tasks: TaskState[]): string {
  if (tasks.length === 0) return 'No tasks were run.';
  return table(
    ['Task', 'Title', 'Status', 'Rounds'],
    tasks.map((t) => {
      const status = t.skipped ? 'needs human (skipped)' : t.status.replace('_', ' ');
      return row(t.id, t.title, status, roundsOf(t));
    }),
  );
}

function lastTests(tasks: TaskState[]): string {
  const lines = tasks.flatMap((t) => {
    if (!t.lastTest) return [];
    const first = t.lastTest.report.split('\n').find((l) => l.trim()) ?? '';
    return [`- ${t.id}: ${t.lastTest.passed ? 'passed' : 'FAILED'} - ${cell(first)}`];
  });
  return lines.join('\n') || 'None. No task was tested.';
}

function timeline(events: RelayEvent[]): string {
  return events
    .flatMap((event) => {
      const text = describe(event);
      return text ? [`- ${event.ts.slice(11, 19)} ${text.replace(/\r?\n/g, ' ')}`] : [];
    })
    .join('\n');
}

function handoffs(events: RelayEvent[]): string {
  const rows = events
    .filter((e): e is EventOf<'handoff'> => e.type === 'handoff')
    .map((e) => row(e.ts.slice(11, 19), e.payload.from, e.payload.to, e.payload.reason));
  return rows.length > 0 ? table(['Time', 'From', 'To', 'Reason'], rows) : 'None.';
}

function rejections(tasks: TaskState[]): string {
  const blocks = tasks.flatMap((task) =>
    task.history.map((rejection) => {
      const reason =
        rejection.by === 'reviewer'
          ? rejection.details.map((point, i) => `${i + 1}. ${point}`).join('\n')
          : ['```text', ...rejection.details, '```'].join('\n');
      return `### ${task.id}, round ${rejection.round}, by the ${rejection.by}\n\n${reason}`;
    }),
  );
  return blocks.length > 0 ? blocks.join('\n\n') : 'None.';
}

function costs(state: RunState): string {
  const agents = Object.entries(state.cost.byAgent);
  const sum = (key: 'inputTokens' | 'outputTokens') => agents.reduce((n, [, a]) => n + a[key], 0);
  const rows = agents.map(([agent, a]) => row(agent, money(a.usd), a.inputTokens, a.outputTokens));
  const total = `**${money(state.cost.totalUsd)}**`;
  rows.push(row('**Total**', total, sum('inputTokens'), sum('outputTokens')));
  return [
    'These are estimated equivalent API cost figures. On a subscription they are not money spent.',
    `The cap for this run was ${money(state.config.budget.maxUsdPerRun)}.`,
    '',
    table(['Agent', 'Estimated cost', 'Input tokens', 'Output tokens'], rows),
  ].join('\n');
}

function lessons(state: RunState, tasks: TaskState[]): string {
  const lines: string[] = [];
  const most = Math.max(1, ...tasks.map(roundsOf));
  if (most > 1) {
    const worst = tasks
      .filter((t) => roundsOf(t) === most)
      .map((t) => `${t.id} (${t.title}), ${most} rounds`);
    lines.push(`Tasks that needed the most rounds: ${worst.join('; ')}.`);
  } else if (tasks.length > 0 && tasks.every((t) => t.status === 'done')) {
    lines.push('Every task passed first time.');
  }
  const needsHuman = tasks.filter((t) => t.status === 'needs_human').map((t) => t.id);
  if (needsHuman.length > 0) lines.push(`Needed a human: ${needsHuman.join(', ')}.`);
  const unfinished = tasks
    .filter((t) => t.status !== 'done' && t.status !== 'needs_human')
    .map((t) => t.id);
  if (unfinished.length > 0) lines.push(`Never finished: ${unfinished.join(', ')}.`);
  if (state.planning.attempts > 1) {
    lines.push(`The Planner needed ${state.planning.attempts} attempts.`);
  }
  return lines.map((line) => `- ${cell(line)}`).join('\n') || 'Nothing to report.';
}

export function buildReport(events: RelayEvent[]): string {
  const state = replay(events);
  const tasks = state.taskOrder.map((id) => state.tasks[id] as TaskState);
  const sections: Array<[string, string]> = [
    ['Tasks', taskTable(tasks)],
    ['Timeline', timeline(events)],
    ['Handoffs', handoffs(events)],
    ['Rejections', rejections(tasks)],
    ['Last test result', lastTests(tasks)],
    ['Cost per agent', costs(state)],
    ['Lessons', lessons(state, tasks)],
  ];
  const body = sections.map(([title, text]) => `## ${title}\n\n${text}`);
  return `${[summary(state, events), ...body].join('\n\n')}\n`;
}
