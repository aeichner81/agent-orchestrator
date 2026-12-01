// Runs the real engine against the real FakeRunner, with an in-memory store and a scripted operator.
import { join } from 'node:path';
import {
  FakeRunner, MemoryStore, parseEventLog, startRun,
  type AgentCall, type AgentResult, type EngineDeps, type NeedsHumanDecision, type Operator,
  type RelayEvent, type ScriptedCall, type Task,
} from '../../src/index.js';
import { put, REPO_ROOT, tempDir } from './tmp.js';

export const SPEC = '# Spec\n\n- AC-1: first\n- AC-2: second\n';

type Role = ScriptedCall['role'];
export type Overrides = Record<string, AgentResult>;

const HAPPY: Record<'builder' | 'tester' | 'reviewer' | 'integrator', AgentResult> = {
  builder: { kind: 'build', summary: 'built' },
  tester: { kind: 'test', passed: true, report: 'all tests pass' },
  reviewer: { kind: 'review', approved: true, points: [] },
  integrator: { kind: 'integrate', merged: true, output: 'suite passes' },
};

export const testFails = (report = 'expected 5, got 4'): AgentResult => ({
  kind: 'test', passed: false, report,
});
export const changesRequested = (...points: string[]): AgentResult => ({
  kind: 'review', approved: false, points: points.length > 0 ? points : ['rename it'],
});
export const planResult = (tasks: Task[]): AgentResult => ({
  kind: 'plan', graph: { tasks }, planMarkdown: '# Plan\n',
});

export interface ScriptOptions {
  tasks: Task[];
  questions?: string[];
  /** Planner results by attempt. Defaults to one valid plan. */
  plans?: AgentResult[];
  /** Keyed "role:taskId:attempt". Anything not listed succeeds. */
  overrides?: Overrides;
  costUsd?: number;
}

export function scriptFor(options: ScriptOptions): { calls: unknown[] } {
  const events = options.costUsd === undefined
    ? []
    : [{ type: 'cost_update', costUsd: options.costUsd, inputTokens: 100, outputTokens: 10 }];
  const entry = (role: Role, taskId: string | null, attempt: number, result: AgentResult) => ({
    role, taskId, attempt, result, events,
  });
  const calls = [
    entry('analyst', null, 1, { kind: 'questions', questions: options.questions ?? [] }),
    ...(options.plans ?? [planResult(options.tasks)]).map((plan, i) => entry('planner', null, i + 1, plan)),
  ];
  const taskIds = new Set([
    ...options.tasks.map((t) => t.id),
    ...Object.keys(options.overrides ?? {}).map((key) => key.split(':')[1] ?? ''),
  ]);
  for (const taskId of taskIds) {
    for (const role of ['builder', 'tester', 'reviewer', 'integrator'] as const) {
      for (let attempt = 1; attempt <= 8; attempt++) {
        const result = options.overrides?.[`${role}:${taskId}:${attempt}`] ?? HAPPY[role];
        calls.push(entry(role, taskId, attempt, result));
      }
    }
  }
  return { calls };
}

export class ScriptedOperator implements Operator {
  readonly log: string[] = [];
  askQuestion: Operator['askQuestion'] = async ({ index }) => `answer ${index + 1}`;
  reviewPlan: Operator['reviewPlan'] = async () => 'approve';
  resolveNeedsHuman: Operator['resolveNeedsHuman'] = async (): Promise<NeedsHumanDecision> => ({
    action: 'skip',
  });
  reviewFinal: Operator['reviewFinal'] = async () => 'approve';
  resolveBudget?: Operator['resolveBudget'];

  constructor(overrides: Partial<Operator> = {}) {
    Object.assign(this, overrides);
    for (const name of ['askQuestion', 'reviewPlan', 'resolveNeedsHuman', 'reviewFinal'] as const) {
      const original = this[name] as (view: never) => Promise<unknown>;
      Object.assign(this, {
        [name]: (view: never) => {
          this.log.push(name);
          return original(view);
        },
      });
    }
  }
}

export const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

export interface HarnessOptions extends ScriptOptions {
  config?: Record<string, unknown>;
  operator?: Partial<Operator>;
  hold?: (call: AgentCall) => Promise<void>;
  store?: MemoryStore;
}

export async function harness(options: HarnessOptions) {
  const targetDir = tempDir();
  if (options.config) put(targetDir, 'relay.config.json', JSON.stringify(options.config));
  const store = options.store ?? new MemoryStore();
  const specPath = join(targetDir, 'SPEC.md');
  await store.writeText(specPath, SPEC);
  // Holding for one turn of the event loop lets every startable agent start before any finishes.
  const runner = new FakeRunner(scriptFor(options), { hold: options.hold ?? tick });
  const operator = new ScriptedOperator(options.operator);
  let seconds = 0;
  const deps: EngineDeps = {
    relayRoot: REPO_ROOT,
    runner,
    operator,
    store,
    clock: () => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds++)),
    newRunId: () => 'run-1',
  };
  return { targetDir, specPath, store, runner, operator, deps };
}

export async function run(options: HarnessOptions) {
  const setup = await harness(options);
  const result = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
  const events = await readEvents(setup.store, result.runDir);
  const file = (path: string) => setup.store.readText(join(setup.targetDir, path));
  return { ...setup, result, events, file };
}

export async function readEvents(store: MemoryStore, runDir: string): Promise<RelayEvent[]> {
  return parseEventLog((await store.readText(join(runDir, 'events.jsonl'))) ?? '').events;
}
