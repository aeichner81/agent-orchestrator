// AC-3 (parallel limit) and AC-15 (dependency order), both verified from events.
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentCall } from '../src/index.js';
import { run, tick } from './support/harness.js';
import { task } from './support/graphs.js';
import { doneIndex, firstAgentIndex, peakAgents, peakTasksInProgress } from './support/timeline.js';
import { removeTempDirs } from './support/tmp.js';

afterAll(removeTempDirs);

const four = ['T1', 'T2', 'T3', 'T4'].map((id) => task(id));
const WORKERS = ['builder', 'tester', 'reviewer', 'integrator'] as const;

/** Agents finish at different speeds, so that work overlaps in different ways. */
const uneven = async (call: AgentCall) => {
  const turns = 1 + ((call.callId.length * 7 + (call.taskId?.charCodeAt(1) ?? 0)) % 6);
  for (let i = 0; i < turns; i++) await tick();
};

describe('AC-3: the parallel limit', () => {
  it.each([
    ['even', undefined],
    ['uneven', uneven],
  ])('never has more than 2 Builders or tasks active with 4 independent tasks (%s speeds)', async (_name, hold) => {
    const { events, result } = await run({ tasks: four, hold });
    expect(result.outcome).toBe('completed');
    expect(peakAgents(events, 'builder')).toBe(2);
    expect(peakTasksInProgress(events)).toBe(2);
    expect(peakAgents(events, ...WORKERS)).toBeLessThanOrEqual(2);
  });

  // Proves the measurement can see more than 2, so the test above means something.
  it('reaches 3 when the limit is 3', async () => {
    const { events } = await run({ tasks: four, config: { maxParallel: 3 } });
    expect(peakAgents(events, 'builder')).toBe(3);
    expect(peakTasksInProgress(events)).toBe(3);
  });

  it('runs one integration at a time', async () => {
    const { events } = await run({ tasks: four, config: { maxParallel: 4 }, hold: uneven });
    expect(peakAgents(events, 'integrator')).toBe(1);
  });
});

describe('AC-15: dependency order', () => {
  it.each([
    ['a chain', [task('T3', { dependsOn: ['T2'] }), task('T2', { dependsOn: ['T1'] }), task('T1')]],
    [
      'a diamond',
      [
        task('T1'),
        task('T2', { dependsOn: ['T1'] }),
        task('T3', { dependsOn: ['T1'] }),
        task('T4', { dependsOn: ['T2', 'T3'] }),
      ],
    ],
  ])('starts no work on a task in %s until its dependencies are Done', async (_name, tasks) => {
    const { events, result } = await run({ tasks, config: { maxParallel: 4 }, hold: uneven });
    expect(result.outcome).toBe('completed');
    for (const t of tasks) {
      expect(doneIndex(events, t.id)).toBeGreaterThan(-1);
      for (const dependency of t.dependsOn) {
        expect(firstAgentIndex(events, t.id)).toBeGreaterThan(doneIndex(events, dependency));
      }
    }
  });
});
