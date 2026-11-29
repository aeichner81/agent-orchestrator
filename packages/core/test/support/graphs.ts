import type { Task, TaskGraph } from '../../src/index.js';

export function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    description: `Do ${id}`,
    acceptanceCriteria: ['AC-1', 'AC-2'],
    dependsOn: [],
    likelyFiles: [],
    size: 'S',
    ...overrides,
  };
}

export function graphOf(...tasks: Task[]): TaskGraph {
  return { tasks };
}
