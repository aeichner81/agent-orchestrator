import { describeRejection, type FinalSummary, type NeedsHumanView, type PlanView } from '@agent-relay/core';
import { join } from 'node:path';

const list = (items: string[]) => items.join(', ') || 'none';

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
    return `  ${t.id} ${t.title}: ${status}, ${t.rounds} round${t.rounds === 1 ? '' : 's'}`;
  });
  return [
    '',
    'Final review (Gate 2)',
    ...tasks,
    `Needs a human: ${list(summary.needsHuman)}`,
    `Blocked: ${list(summary.blocked)}`,
    `Estimated cost: $${summary.costUsd.toFixed(2)} (estimated equivalent API cost)`,
    'Relay records your decision but does not merge anything yet. Merging arrives in Phase 3.',
  ].join('\n');
}
