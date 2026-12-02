import type { RelayEvent, TaskStatus } from '../events/types.js';
import type { Rejection, RunState } from '../events/reducer.js';
import type { Workspace } from '../git/workspace.js';
import type { TaskGraph } from '../graph/schema.js';
import type { Runner } from '../runners/types.js';
import type { Store } from '../store.js';
import type { ProjectChecks } from './commands.js';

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
  tasks: Array<{
    id: string;
    title: string;
    status: TaskStatus;
    skipped: boolean;
    rounds: number;
    /** The Tester's last report. */
    test: { passed: boolean; report: string } | null;
    /** What the task changed, for example '2 files changed, 9 insertions(+)'. Null without Git. */
    diff: string | null;
  }>;
  needsHuman: string[];
  blocked: string[];
  costUsd: number;
  /** What the operator runs to merge the work. Relay never runs it (D50). Null without Git. */
  mergeCommand: string | null;
}

/** A cap that paused the run (AC-24). */
export interface BudgetView {
  cap: 'run' | 'call_usd' | 'call_turns';
  reason: string;
  spentUsd: number;
  /** The cap that was reached: dollars for the run and call_usd, turns for call_turns. */
  limit: number;
  /** Not offered for the run cap, because the cap would still be reached. */
  canContinue: boolean;
}

export type BudgetDecision =
  | { action: 'continue' }
  | { action: 'raise'; usd?: number; turns?: number }
  | { action: 'stop' };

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
  /** Without it, a run that hits a cap stays paused until it is resumed. */
  resolveBudget?(view: BudgetView, signal?: AbortSignal): Promise<BudgetDecision>;
}

export interface EngineDeps {
  /** Relay's own folder, holding agents/ and the default relay.config.json. */
  relayRoot: string;
  runner: Runner;
  operator: Operator;
  store: Store;
  /** The target's Git. Real runs need it. */
  workspace?: Workspace;
  /** Runs the project's build and test commands on a merge. Full real runs need it (D63). */
  checks?: ProjectChecks;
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
