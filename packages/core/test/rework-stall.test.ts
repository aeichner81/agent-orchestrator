// D74: in a rework round, a Builder that changes nothing is a rejection, not a failed call.
import { afterAll, describe, expect, it } from 'vitest';
import { resumeRun, startRun, type AgentResult, type NeedsHumanView } from '../src/index.js';
import { harness, readEvents, testFails, type HarnessOptions } from './support/harness.js';
import { task } from './support/graphs.js';
import { removeTempDirs } from './support/tmp.js';
import { fakeWorkspace, passingChecks } from './support/workspace.js';

afterAll(removeTempDirs);

const BLOCKED: AgentResult = { kind: 'build', summary: 'Status: BLOCKED, I need package.json' };

/** The listed Builder attempts of T1 leave nothing to commit. */
async function stalled(attempts: number[], options: Partial<HarnessOptions> = {}) {
  const setup = await harness({
    tasks: [task('T1')],
    ...options,
    overrides: {
      'tester:T1:1': testFails('boom'),
      ...Object.fromEntries(attempts.map((n) => [`builder:T1:${n}`, BLOCKED])),
    },
  });
  setup.deps.workspace = fakeWorkspace({
    commitAll: async (_dir, _message, marker) =>
      attempts.some((n) => marker.endsWith(`builder:T1:${n}`)) ? null : 'abcdef1234567',
  }).workspace;
  setup.deps.checks = passingChecks();
  const result = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
  const events = await readEvents(setup.store, result.runDir);
  return { ...setup, result, events };
}

describe('a rework round that changes nothing (D74, AC-4)', () => {
  it('counts as a rejection and ends at Needs human', async () => {
    const views: NeedsHumanView[] = [];
    const { result, events } = await stalled([2, 3], {
      operator: {
        resolveNeedsHuman: async (view) => {
          views.push(view);
          return { action: 'skip' };
        },
      },
    });
    expect(result.outcome).not.toBe('paused');
    expect(result.state.tasks.T1?.status).toBe('needs_human');
    expect(views[0]?.history.map((r) => r.by)).toEqual(['tester', 'builder', 'builder']);
    expect(views[0]?.history[1]?.details).toEqual([BLOCKED.kind === 'build' && BLOCKED.summary]);
    const finished = events.filter((e) => e.type === 'agent_finished' && e.payload.role === 'builder');
    expect(finished).toHaveLength(3);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'handoff',
      payload: expect.objectContaining({ rejection: true, reason: 'the Builder changed nothing' }),
    }));
  });

  it('gives the next Builder the original failure and its own explanation', async () => {
    const { runner, result } = await stalled([2]);
    expect(result.state.tasks.T1?.status).toBe('done');
    const third = runner.calls.filter((c) => c.role === 'builder')[2]!;
    expect(third.input.feedback).toHaveLength(2);
    expect(third.input.feedback[0]).toContain('boom');
    expect(third.input.feedback[1]).toContain('Status: BLOCKED');
  });

  it('keeps only the latest explanation', async () => {
    const { runner } = await stalled([2, 3], { config: { maxReviewRounds: 3 } });
    const fourth = runner.calls.filter((c) => c.role === 'builder')[3]!;
    expect(fourth.input.feedback).toHaveLength(2);
  });

  it('keeps the operator note on a retry', async () => {
    const { runner } = await stalled([2, 3, 4], {
      operator: { resolveNeedsHuman: async () => ({ action: 'retry', note: 'use import' }) },
    });
    const fifth = runner.calls.filter((c) => c.role === 'builder')[4]!;
    expect(fifth.input.feedback.join('\n')).toContain('use import');
  });

  it('still pauses when the first attempt changes nothing (D39)', async () => {
    const { result, deps, targetDir } = await stalled([1]);
    expect(result.outcome).toBe('paused');
    const again = await resumeRun({ targetDir, runId: result.runId }, deps);
    expect(again.state.message).toContain('The Builder changed nothing');
  });
});
