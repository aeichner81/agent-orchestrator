// NFR-2 budget pauses: engine-level groundwork for AC-24 (D23). The raise or stop prompt is Phase 3.
import { afterAll, describe, expect, it } from 'vitest';
import type { RelayEvent } from '../src/index.js';
import { run } from './support/harness.js';
import { task } from './support/graphs.js';
import { ofType, peakAgents, startedAgents } from './support/timeline.js';
import { removeTempDirs } from './support/tmp.js';

afterAll(removeTempDirs);

const four = ['T1', 'T2', 'T3', 'T4'].map((id) => task(id));
const capped = (maxUsdPerRun: number) => ({ budget: { maxUsdPerRun } });

const spentBefore = (events: RelayEvent[], index: number) =>
  ofType(events.slice(0, index), 'cost_update').reduce((sum, e) => sum + e.payload.costUsd, 0);

describe('cost accounting', () => {
  it('totals the cost per agent and per run', async () => {
    const { result, events } = await run({ tasks: [task('T1')], costUsd: 0.25 });
    expect(startedAgents(events)).toHaveLength(6);
    expect(result.state.cost.totalUsd).toBeCloseTo(1.5);
    expect(result.state.cost.byAgent['builder:T1']).toEqual({ usd: 0.25, inputTokens: 100, outputTokens: 10 });
    expect(Object.keys(result.state.cost.byAgent)).toHaveLength(6);
  });
});

describe('the run cap', () => {
  it.each([1, 3, 4, 7])('starts no new call once $%i is spent, lets active calls finish, then pauses', async (cap) => {
    const { events, result } = await run({ tasks: four, costUsd: 1, config: capped(cap) });
    expect(result.outcome).toBe('paused');
    expect(result.state.status).toBe('paused');
    events.forEach((event, i) => {
      if (event.type === 'agent_started') expect(spentBefore(events, i)).toBeLessThan(cap);
    });
    expect(ofType(events, 'agent_finished')).toHaveLength(ofType(events, 'agent_started').length);
    expect(events.at(-1)).toMatchObject({ type: 'run_paused', payload: { capUsd: cap } });
    expect(ofType(events, 'run_paused')[0]?.payload.spentUsd).toBeGreaterThanOrEqual(cap);
    expect(ofType(events, 'run_finished')).toEqual([]);
  });

  it('records what the finished calls produced before pausing', async () => {
    // Both Builders start under the cap, and their two costs then reach it.
    const { events } = await run({ tasks: four, costUsd: 1, config: capped(4) });
    expect(peakAgents(events, 'builder')).toBe(2);
    expect(ofType(events, 'handoff')).toHaveLength(2);
  });

  it('does not pause when the cap is reached by the last call', async () => {
    // One task is six calls: analyst, planner and four stages.
    const { result } = await run({ tasks: [task('T1')], costUsd: 1, config: capped(6) });
    expect(result.outcome).toBe('completed');
  });
});
