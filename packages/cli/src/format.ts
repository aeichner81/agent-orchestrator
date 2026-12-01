import {
  describeRejection, type BudgetView, type FinalSummary, type NeedsHumanView, type PlanView,
} from '@agent-relay/core';
import { join } from 'node:path';

const list = (items: string[]) => items.join(', ') || 'none';

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim()) ?? '';
  return line.length > 100 ? `${line.slice(0, 97)}...` : line;
}

export function formatBudget(view: BudgetView): string {
  return [
    '',
    'Budget limit reached',
    view.reason,
    `Estimated cost so far: $${view.spentUsd.toFixed(2)} (estimated equivalent API cost)`,
  ].join('\n');
}

export function formatPlan(view: PlanView): string {
  const tasks = view.graph.tasks.map((t) =>
    [
      `  ${t.id} [${t.size}] ${t.title}`,
      `      covers: ${list(t.acceptanceCriteria)}   depends on: ${list(t.dependsOn)}`,
    ].join('\n'),
  );
  const refused =
    view.errors.length > 0
      ? [
          '',
          'The edited plan was rejected:',
          ...view.errors.map((error) => `  - ${error}`),
          'Fix it and reload. Approving now uses the last valid plan, shown above.',
        ]
      : [];
  return [
    '',
    'Plan (Gate 1)',
    ...tasks,
    '',
    `Full plan:  ${join(view.planDir, 'PLAN.md')}`,
    `Task graph: ${join(view.planDir, 'tasks.json')}`,
    ...refused,
    ...(view.unusedEdit
      ? [
          '',
          'Warning: tasks.json was changed but not reloaded, so approving would ignore your change.',
          'Reload to use it. Approving again uses the last valid plan, shown above.',
        ]
      : []),
  ].join('\n');
}

export function formatNeedsHuman(view: NeedsHumanView): string {
  return [
    '',
    `Task ${view.taskId} "${view.title}" needs a human.`,
    ...view.history.map(describeRejection),
  ].join('\n');
}

export function formatSummary(summary: FinalSummary): string {
  const tasks = summary.tasks.map((t) => {
    const status = t.skipped ? 'needs human (skipped)' : t.status.replace('_', ' ');
    const head = `  ${t.id} ${t.title}: ${status}, ${t.rounds} round${t.rounds === 1 ? '' : 's'}`;
    const test = t.test ? [`      tests: ${t.test.passed ? 'passed' : 'FAILED'} - ${firstLine(t.test.report)}`] : [];
    const changes = t.diff ? [`      changes: ${t.diff}`] : [];
    return [head, ...test, ...changes].join('\n');
  });
  return [
    '',
    'Final review (Gate 2)',
    ...tasks,
    `Needs a human: ${list(summary.needsHuman)}`,
    `Blocked: ${list(summary.blocked)}`,
    `Estimated cost: $${summary.costUsd.toFixed(2)} (estimated equivalent API cost)`,
    ...(summary.mergeCommand
      ? [
          '',
          'Relay never merges or pushes. When you are happy with the result, run this in the target repo:',
          `  ${summary.mergeCommand}`,
        ]
      : []),
  ].join('\n');
}
