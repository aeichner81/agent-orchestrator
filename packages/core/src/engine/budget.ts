import type { RunState } from '../events/reducer.js';

/** At the cap, no new agent call starts. On a subscription these dollars are estimates (NFR-5). */
export const isBudgetUsedUp = (state: RunState) =>
  state.cost.totalUsd >= state.config.budget.maxUsdPerRun;
