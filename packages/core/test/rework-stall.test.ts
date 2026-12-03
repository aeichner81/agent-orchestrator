// D74: in a rework round, a Builder that changes nothing is a rejection, not a failed call.
import { afterAll, describe, expect, it } from 'vitest';
import { replay, resumeRun, startRun, type AgentResult, type NeedsHumanView } from '../src/index.js';
import { changesRequested, harness, readEvents, testFails, type HarnessOptions } from './support/harness.js';
import { task } from './support/graphs.js';
import { removeTempDirs } from './support/tmp.js';
import { fakeWorkspace, passingChecks } from './support/workspace.js';

afterAll(removeTempDirs);

const BLOCKED: AgentResult = { kind: 'build', summary: 'Status: BLOCKED, I need package.json' };

/**
 * The listed Builder attempts of T1 leave nothing to commit. The first Tester call fails, and so
 * does the second, which is the D81 re-test, unless an override says otherwise.
 */
async function stalled(attempts: number[], options: Partial<HarnessOptions> = {}) {
  const setup = await harness({
    tasks: [task('T1')],
    ...options,
    overrides: {
      'tester:T1:1': testFails('boom'),
      'tester:T1:2': testFails('boom again'),
      ...Object.fromEntries(attempts.map((n) => [`builder:T1:${n}`, BLOCKED])),
      ...options.overrides,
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
    expect(views[0]?.history.map((r) => r.by)).toEqual(['tester', 'tester', 'builder']);
    expect(views[0]?.history[2]?.details).toEqual([BLOCKED.kind === 'build' && BLOCKED.summary]);
    const finished = events.filter((e) => e.type === 'agent_finished' && e.payload.role === 'builder');
    expect(finished).toHaveLength(3);
    expect(finished.map((e) => e.type === 'agent_finished' && e.payload.retest)).toEqual([undefined, true, undefined]);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'handoff',
      payload: expect.objectContaining({ rejection: true, from: 'builder:T1', to: 'operator' }),
    }));
  });

  it('gives the next Builder the original failure and its own explanation', async () => {
    const { runner, result } = await stalled([2, 3], { config: { maxReviewRounds: 3 } });
    expect(result.state.tasks.T1?.status).toBe('done');
    const fourth = runner.calls.filter((c) => c.role === 'builder')[3]!;
    expect(fourth.input.feedback).toHaveLength(2);
    expect(fourth.input.feedback[0]).toContain('boom again');
    expect(fourth.input.feedback[1]).toContain('Status: BLOCKED');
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

describe('re-testing once when a Tester failure leads to no change (D81, AC-17)', () => {
  const passes: AgentResult = { kind: 'test', passed: true, report: 'all pass' };

  it('runs the Tester again instead of counting a rejection', async () => {
    const { result, runner, events } = await stalled([2], { overrides: { 'tester:T1:2': passes } });
    expect(result.state.tasks.T1?.status).toBe('done');
    expect(result.state.tasks.T1?.history.map((r) => r.by)).toEqual(['tester']);
    expect(runner.calls.filter((c) => c.role === 'builder')).toHaveLength(2);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'handoff',
      agent: expect.anything(),
      payload: expect.objectContaining({ from: 'builder:T1', to: 'tester:T1', rejection: false }),
    }));
  });

  it('tells the Tester what it reported and why nothing changed', async () => {
    const { runner } = await stalled([2], { overrides: { 'tester:T1:2': passes } });
    const [first, second] = runner.calls.filter((c) => c.role === 'tester');
    expect(first!.input.retest).toBeUndefined();
    expect(second!.input.retest).toContain('boom');
    expect(second!.input.retest).toContain('Status: BLOCKED');
    expect(second!.prompt).toContain('changed nothing');
  });

  it('does not re-test after a Reviewer rejection', async () => {
    const { result, events } = await stalled([2, 3], {
      overrides: { 'tester:T1:1': passes, 'tester:T1:2': passes, 'reviewer:T1:1': changesRequested() },
    });
    expect(result.state.tasks.T1?.history.map((r) => r.by)).toEqual(['reviewer', 'builder', 'builder']);
    expect(events.some((e) => e.type === 'agent_finished' && e.payload.retest)).toBe(false);
  });

  it('re-tests again after an operator retry', async () => {
    const { events } = await stalled([2, 3, 5], {
      overrides: { 'tester:T1:3': testFails('still'), 'tester:T1:4': passes },
      operator: { resolveNeedsHuman: async () => ({ action: 'retry', note: 'look again' }) },
    });
    expect(events.filter((e) => e.type === 'agent_finished' && e.payload.retest)).toHaveLength(2);
  });

  it('reduces an older log, without the mark, as before (AC-27)', async () => {
    const { events } = await stalled([2], { overrides: { 'tester:T1:2': passes } });
    const at = events.findIndex((e) => e.type === 'agent_finished' && e.payload.retest);
    const old = events.slice(0, at + 1).map((e) =>
      e.type === 'agent_finished' && e.payload.retest ? { ...e, payload: { ...e.payload, retest: undefined } } : e,
    );
    expect(replay(old).tasks.T1?.history.map((r) => r.by)).toEqual(['tester', 'builder']);
    expect(replay(events.slice(0, at + 1)).tasks.T1?.history.map((r) => r.by)).toEqual(['tester']);
  });
});
