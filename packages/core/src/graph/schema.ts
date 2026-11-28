import { z } from 'zod';

// IDs end up in branch names (relay/task-<id>), so only branch-safe characters are allowed.
export const TaskIdSchema = z.string().regex(/^[A-Za-z0-9_-]+$/, 'use only letters, digits, _ and -');

export const TaskSchema = z.strictObject({
  id: TaskIdSchema,
  title: z.string().min(1),
  description: z.string(),
  acceptanceCriteria: z.array(z.string()),
  dependsOn: z.array(z.string()),
  likelyFiles: z.array(z.string()),
  // L is part of the schema so that it gets its own "split this task" error.
  size: z.enum(['S', 'M', 'L']),
});

export const TaskGraphSchema = z.strictObject({
  tasks: z.array(TaskSchema).min(1),
});

export type Task = z.infer<typeof TaskSchema>;
export type TaskGraph = z.infer<typeof TaskGraphSchema>;
