import { TaskGraphSchema, type Task, type TaskGraph } from './schema.js';

export type GraphValidation = { ok: true; graph: TaskGraph } | { ok: false; errors: string[] };

export function validateTaskGraph(input: unknown, criteria: string[]): GraphValidation {
  const parsed = TaskGraphSchema.safeParse(input);
  if (!parsed.success) {
    const errors = parsed.error.issues.map(
      (issue) => `Task graph schema: ${issue.path.join('.') || '(root)'}: ${issue.message}`,
    );
    return { ok: false, errors };
  }

  const { tasks } = parsed.data;
  const errors = [
    ...duplicateIds(tasks),
    ...unknownDependencies(tasks),
    ...cycles(tasks),
    ...uncovered(tasks, criteria),
    ...tooLarge(tasks),
  ];
  return errors.length > 0 ? { ok: false, errors } : { ok: true, graph: parsed.data };
}

function duplicateIds(tasks: Task[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { id } of tasks) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return [...duplicates].map((id) => `Duplicate task ID: ${id}`);
}

function unknownDependencies(tasks: Task[]): string[] {
  const ids = new Set(tasks.map((t) => t.id));
  return tasks.flatMap((t) =>
    t.dependsOn
      .filter((dep) => !ids.has(dep))
      .map((dep) => `Task ${t.id} depends on unknown task ${dep}`),
  );
}

/** Depth-first search; reports the path of each back edge it finds. */
function cycles(tasks: Task[]): string[] {
  const dependencies = new Map(tasks.map((t) => [t.id, t.dependsOn]));
  const finished = new Set<string>();
  const path: string[] = [];
  const errors: string[] = [];

  const visit = (id: string): void => {
    const onPath = path.indexOf(id);
    if (onPath >= 0) {
      errors.push(`Dependency cycle: ${[...path.slice(onPath), id].join(' -> ')}`);
      return;
    }
    if (finished.has(id) || !dependencies.has(id)) return;
    path.push(id);
    for (const dep of dependencies.get(id) ?? []) visit(dep);
    path.pop();
    finished.add(id);
  };

  for (const { id } of tasks) visit(id);
  return errors;
}

function uncovered(tasks: Task[], criteria: string[]): string[] {
  const covered = new Set(tasks.flatMap((t) => t.acceptanceCriteria));
  const missing = criteria.filter((id) => !covered.has(id));
  return missing.length > 0
    ? [`Acceptance criteria not covered by any task: ${missing.join(', ')}`]
    : [];
}

function tooLarge(tasks: Task[]): string[] {
  return tasks
    .filter((t) => t.size === 'L')
    .map((t) => `Task ${t.id} is sized L. Split it into smaller tasks.`);
}
