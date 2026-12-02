// The settings' shape and defaults. No file access, so the dashboard can load it too.
import { z } from 'zod';

export const CONFIG_FILE = 'relay.config.json';

export const TaskStageSchema = z.enum(['build', 'test', 'review', 'integrate']);
export type TaskStage = z.infer<typeof TaskStageSchema>;

// D16: only the per-task stages are configurable.
const StageOrderSchema = z.array(TaskStageSchema).superRefine((stages, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (stages[0] !== 'build') fail('build must be first');
  if (stages[stages.length - 1] !== 'integrate') fail('integrate must be last');
  if (new Set(stages).size !== stages.length) fail('a stage is listed more than once');
});

export const RelayConfigSchema = z.strictObject({
  runner: z.enum(['claude-code', 'sdk', 'fake']),
  stageOrder: StageOrderSchema,
  gates: z.strictObject({ plan: z.boolean(), final: z.boolean() }),
  maxParallel: z.int().min(1),
  maxReviewRounds: z.int().min(0),
  maxQuestions: z.int().min(0),
  budget: z.strictObject({
    maxUsdPerCall: z.number().positive(),
    maxUsdPerRun: z.number().positive(),
    maxTurnsPerCall: z.int().min(1),
  }),
  commands: z.strictObject({ test: z.string(), lint: z.string(), build: z.string() }),
  /** D53: the files the Tester may change, as globs relative to the repo. */
  testPaths: z.array(z.string().min(1)).min(1),
});

export type RelayConfig = z.infer<typeof RelayConfigSchema>;

export const DEFAULT_CONFIG: RelayConfig = {
  runner: 'claude-code',
  stageOrder: ['build', 'test', 'review', 'integrate'],
  gates: { plan: true, final: true },
  maxParallel: 2,
  maxReviewRounds: 2,
  maxQuestions: 5,
  budget: { maxUsdPerCall: 3, maxUsdPerRun: 25, maxTurnsPerCall: 40 },
  commands: { test: 'npm test', lint: 'npm run lint', build: 'npm run build' },
  testPaths: ['test/**', 'tests/**', '**/__tests__/**', '**/*.test.*', '**/*.spec.*'],
};
