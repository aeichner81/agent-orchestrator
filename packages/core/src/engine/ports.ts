import type { RelayEvent, TaskStatus } from '../events/types.js';
import type { Rejection, RunState } from '../events/reducer.js';
import type { Workspace } from '../git/workspace.js';
import type { TaskGraph } from '../graph/schema.js';
import type { Runner } from '../runners/types.js';
import type { Store } from '../store.js';

export interface PlanView {
  graph: TaskGraph;
  planMarkdown: string;
  planDir: string;
  /** Why the last reload was refused. The graph shown is the last valid one. */
  errors: string[];
  /** The operator approved, but tasks.json no longer matches the plan shown (D37). */
  unusedEdit: boolean;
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

/**
 * Everything that needs a person. The engine only ever asks one thing at a time. The signal
 * aborts when the run ends or pauses, and a waiting prompt must then be dropped.
 */
export interface Operator {
  askQuestion(
    view: { question: string; index: number; total: number },
    signal?: AbortSignal,
  ): Promise<string>;
  reviewPlan(view: PlanView, signal?: AbortSignal): Promise<'approve' | 'reject' | 'reload'>;
  resolveNeedsHuman(view: NeedsHumanView, signal?: AbortSignal): Promise<NeedsHumanDecision>;
  reviewFinal(summary: FinalSummary, signal?: AbortSignal): Promise<'approve' | 'reject'>;
}

export interface EngineDeps {
  /** Relay's own folder, holding agents/ and the default relay.config.json. */
  relayRoot: string;
  runner: Runner;
  operator: Operator;
  store: Store;
  /** The target's Git. Real runs need it. */
  workspace?: Workspace;
  /** Aborted by Ctrl+C. The run stops where it is and can be resumed. */
  signal?: AbortSignal;
  /** Told about each event once it is written, to show progress. */
  onEvent?: (event: RelayEvent) => void;
  clock?: () => Date;
  newRunId?: () => string;
}

export interface RunResult {
  runId: string;
  runDir: string;
  outcome: NonNullable<RunState['outcome']> | 'paused';
  state: RunState;
}
