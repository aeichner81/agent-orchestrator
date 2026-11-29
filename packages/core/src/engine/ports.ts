import type { TaskStatus } from '../events/types.js';
import type { Rejection, RunState } from '../events/reducer.js';
import type { TaskGraph } from '../graph/schema.js';
import type { Runner } from '../runners/types.js';
import type { Store } from '../store.js';

export interface PlanView {
  graph: TaskGraph;
  planMarkdown: string;
  planDir: string;
  /** Why the last reload was refused. The graph shown is the last valid one. */
  errors: string[];
}

export interface NeedsHumanView {
  taskId: string;
  title: string;
  history: Rejection[];
  canRetry: boolean;
}

export type NeedsHumanDecision =
  | { action: 'retry'; note: string }
  | { action: 'skip' }
  | { action: 'stop' };

export interface FinalSummary {
  tasks: Array<{ id: string; title: string; status: TaskStatus; skipped: boolean; rounds: number }>;
  needsHuman: string[];
  blocked: string[];
  costUsd: number;
}

/** Everything that needs a person. The engine only ever asks one thing at a time. */
export interface Operator {
  askQuestion(view: { question: string; index: number; total: number }): Promise<string>;
  reviewPlan(view: PlanView): Promise<'approve' | 'reject' | 'reload'>;
  resolveNeedsHuman(view: NeedsHumanView): Promise<NeedsHumanDecision>;
  reviewFinal(summary: FinalSummary): Promise<'approve' | 'reject'>;
}

export interface EngineDeps {
  /** Relay's own folder, holding agents/ and the default relay.config.json. */
  relayRoot: string;
  runner: Runner;
  operator: Operator;
  store: Store;
  clock?: () => Date;
  newRunId?: () => string;
}

export interface RunResult {
  runId: string;
  runDir: string;
  outcome: NonNullable<RunState['outcome']> | 'paused';
  state: RunState;
}
