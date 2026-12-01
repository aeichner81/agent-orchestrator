// AC-7, AC-14, AC-15, AC-17, AC-23, D51, D54, D55, D57: a real run goes through every stage.
// The FakeRunner plays the agents and a fake workspace plays Git, so no process or network is used.
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  FakeRunner, replay, resumeRun, startRun, type FinalSummary, type Workspace, type WorkspaceDiff,
} from '../src/index.js';
import { buildPrompt } from '../src/engine/prompt.js';
import { harness, readEvents, scriptFor, testFails, changesRequested, type HarnessOptions } from './support/harness.js';
import { task } from './support/graphs.js';
import { ofType, startedAgents } from './support/timeline.js';
import { removeTempDirs } from './support/tmp.js';

afterAll(removeTempDirs);

const DIFF: WorkspaceDiff = {
  summary: '2 files changed, 9 insertions(+)',
  stat: ' src/tip.js | 5 +++++\n test/tip.test.js | 4 ++++',
  patch: 'diff --git a/src/tip.js b/src/tip.js\n+export const tip = 1;\n',
};

function fakeWorkspace(overrides: Partial<Workspace> = {}) {
  const calls: string[] = [];
  const commits: Array<{ message: string; marker: string }> = [];
  const methods: Workspace = {
    checkStartable: async () => {},
    checkResumable: async (_dir, options) => {
      calls.push(`builderStarted=${options.builderStarted}`);
    },
    hideRelayFolder: async () => {},
    prepare: async () => {},
    commitAll: async (_dir, message, marker) => {
      commits.push({ message, marker });
      return `${String(commits.length).padStart(7, '0')}abcdef`;
    },
    diffFor: async () => DIFF,
    ...overrides,
  };
  const workspace = Object.fromEntries(
    Object.entries(methods).map(([name, method]) => [
      name,
      (...args: unknown[]) => {
        calls.push(name);
        return (method as (...a: unknown[]) => unknown)(...args);
      },
    ]),
  ) as unknown as Workspace;
  return { workspace, calls, commits };
}

const two: HarnessOptions = {
  tasks: [task('T1'), task('T2', { dependsOn: ['T1'] })],
  questions: ['Which currency?'],
};

async function fullRun(options: HarnessOptions = two, workspaceOverrides: Partial<Workspace> = {}) {
  const setup = await harness(options);
  const fake = fakeWorkspace(workspaceOverrides);
  setup.deps.workspace = fake.workspace;
  const start = () =>
    startRun({ specPath: setup.specPath, targetDir: setup.targetDir, cliVersion: '2.1.328' }, setup.deps);
  const result = await start();
  const events = await readEvents(setup.store, result.runDir);
  return { ...setup, ...fake, start, result, events };
}

describe('a real run with every task (D57)', () => {
  it('builds, tests and reviews each task in turn, and completes', async () => {
    const { events, result } = await fullRun();
    expect(startedAgents(events)).toEqual([
      'analyst', 'planner',
      'builder:T1', 'tester:T1', 'reviewer:T1',
      'builder:T2', 'tester:T2', 'reviewer:T2',
    ]);
    expect(result.outcome).toBe('completed');
    expect(Object.values(result.state.tasks).map((t) => t.status)).toEqual(['done', 'done']);
    expect(ofType(events, 'verdict').map((e) => e.payload.verdict)).toEqual(['pass', 'approve', 'pass', 'approve']);
  });

  it('runs one task at a time, because there are no worktrees yet', async () => {
    const { result } = await fullRun({ ...two, config: { maxParallel: 4 } });
    expect(result.state.config.maxParallel).toBe(1);
  });

  it('asks the operator at both gates', async () => {
    const { operator } = await fullRun();
    expect(operator.log).toEqual(['askQuestion', 'reviewPlan', 'reviewFinal']);
  });

  it('skips the integrate stage and says so (D51)', async () => {
    const { events, result } = await fullRun();
    expect(startedAgents(events)).not.toContain('integrator:T1');
    expect(ofType(events, 'merge')).toEqual([]);
    const handoffs = ofType(events, 'handoff').filter((e) => e.payload.from === 'reviewer:T1');
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]!.payload.reason).toMatch(/integration is skipped/i);
    expect(ofType(events, 'task_status').map((e) => e.payload.status)).not.toContain('integrating');
    expect(events[0]).toMatchObject({ payload: { integrate: 'skip' } });
    expect(result.state.integrate).toBe('skip');
  });

  it('still integrates in a run that has no workspace (the demo)', async () => {
    const setup = await harness({ tasks: [task('T1')] });
    const result = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
    const events = await readEvents(setup.store, result.runDir);
    expect(startedAgents(events)).toContain('integrator:T1');
    expect(result.state.integrate).toBe('run');
  });
});

describe('commits (D39, D54)', () => {
  it('commits the Builder\'s and the Tester\'s work, never the Reviewer\'s', async () => {
    const { commits, calls: workspaceCalls, events } = await fullRun({ tasks: [task('T1')] });
    expect(commits.map((c) => c.marker)).toEqual([
      'Relay-Call: run-1 builder:T1:1',
      'Relay-Call: run-1 tester:T1:1',
    ]);
    for (const commit of commits) {
      expect(commit.message).toContain(commit.marker);
      expect(commit.message).toContain('Relay-Task: T1');
    }
    expect(commits[1]!.message).toMatch(/^T1: tests for /);
    expect(workspaceCalls.filter((name) => name === 'prepare')).toHaveLength(3);
    const reviewerStart = events.findIndex((e) => e.type === 'agent_started' && e.payload.role === 'reviewer');
    const tests = events.findIndex((e) => e.type === 'message' && /Committed 0000002/.test(e.payload.text));
    expect(tests).toBeGreaterThan(0);
    expect(tests).toBeLessThan(reviewerStart);
  });

  it('commits the tests before recording that the Tester finished', async () => {
    const { events } = await fullRun({ tasks: [task('T1')] });
    const note = events.findIndex((e) => e.type === 'message' && /Committed 0000002/.test(e.payload.text));
    const done = events.findIndex((e) => e.type === 'agent_finished' && e.payload.role === 'tester');
    expect(note).toBeLessThan(done);
  });

  it('lets a Tester that adds no files pass', async () => {
    const { result, events } = await fullRun(
      { tasks: [task('T1')] },
      { commitAll: async (_dir, _message, marker) => (marker.includes('tester') ? null : 'abcdef1234567') },
    );
    expect(result.outcome).toBe('completed');
    expect(ofType(events, 'message').filter((e) => /Committed/.test(e.payload.text))).toHaveLength(1);
  });

  it('still pauses when a Builder changes nothing', async () => {
    const { result } = await fullRun({ tasks: [task('T1')] }, { commitAll: async () => null });
    expect(result.outcome).toBe('paused');
    expect(result.state.message).toMatch(/Builder changed nothing/);
  });
});

describe('what each agent is told (D54, D55)', () => {
  it('gives the Reviewer the task\'s diff', async () => {
    const { runner } = await fullRun({ tasks: [task('T1')] });
    const reviewer = runner.calls.find((c) => c.role === 'reviewer')!;
    expect(reviewer.input.diff).toEqual({ ...DIFF, truncated: false });
    expect(reviewer.prompt).toContain('2 files changed, 9 insertions(+)');
    expect(reviewer.prompt).toContain('+export const tip = 1;');
    for (const call of runner.calls.filter((c) => c.role !== 'reviewer')) {
      expect(call.input.diff).toBeUndefined();
      expect(call.prompt).not.toContain('export const tip');
    }
  });

  it('cuts a very large diff and says so', async () => {
    const huge = { ...DIFF, patch: `${'+x\n'.repeat(60_000)}END-OF-PATCH` };
    const { runner } = await fullRun({ tasks: [task('T1')] }, { diffFor: async () => huge });
    const reviewer = runner.calls.find((c) => c.role === 'reviewer')!;
    expect(reviewer.input.diff?.truncated).toBe(true);
    expect(reviewer.prompt).not.toContain('END-OF-PATCH');
    expect(reviewer.prompt).toMatch(/cut short/i);
    expect(reviewer.prompt).toContain(DIFF.stat);
    expect(reviewer.prompt.length).toBeLessThan(80_000);
  });

  it('tells the Tester the test command and which files it may change', async () => {
    const { runner } = await fullRun({ tasks: [task('T1')], config: { commands: { test: 'node --test' }, testPaths: ['spec/**'] } });
    const tester = runner.calls.find((c) => c.role === 'tester')!;
    expect(tester.input.testing).toEqual({ command: 'node --test', paths: ['spec/**'] });
    expect(tester.prompt).toContain('node --test');
    expect(tester.prompt).toContain('spec/**');
    expect(runner.calls.find((c) => c.role === 'builder')!.prompt).not.toContain('spec/**');
  });

  it('says nothing about a diff when there is none to show', () => {
    const prompt = buildPrompt({ specPath: 's', task: null, answers: [], feedback: [], planErrors: [] });
    expect(prompt).not.toMatch(/diff/i);
  });
});

describe('sending work back', () => {
  it('commits the Builder\'s second try after a failing test', async () => {
    const { events, commits, result } = await fullRun({
      tasks: [task('T1')], overrides: { 'tester:T1:1': testFails('boom') },
    });
    expect(startedAgents(events)).toEqual([
      'analyst', 'planner', 'builder:T1', 'tester:T1', 'builder:T1', 'tester:T1', 'reviewer:T1',
    ]);
    expect(commits.map((c) => c.marker)).toEqual([
      'Relay-Call: run-1 builder:T1:1', 'Relay-Call: run-1 tester:T1:1',
      'Relay-Call: run-1 builder:T1:2', 'Relay-Call: run-1 tester:T1:2',
    ]);
    expect(result.outcome).toBe('completed');
  });

  it('puts the Reviewer\'s numbered points in front of the Builder', async () => {
    const { runner } = await fullRun({
      tasks: [task('T1')], overrides: { 'reviewer:T1:1': changesRequested('Round to cents') },
    });
    const second = runner.calls.filter((c) => c.role === 'builder')[1]!;
    expect(second.prompt).toMatch(/Reviewer requested changes.*1\. Round to cents/s);
  });
});

describe('Gate 2 (AC-20 as amended, AC-21, D50)', () => {
  const seen = async (workspaceOverrides: Partial<Workspace> = {}, options: HarnessOptions = two) => {
    let summary: FinalSummary | null = null;
    const run = await fullRun(
      { ...options, operator: { reviewFinal: async (s) => { summary = s; return 'approve'; } } },
      workspaceOverrides,
    );
    return { ...run, summary: summary as FinalSummary | null };
  };

  it('shows each task’s diff stat and last test result, and the merge command', async () => {
    const { summary } = await seen();
    expect(summary!.mergeCommand).toBe('git merge relay/integration');
    expect(summary!.tasks.map((t) => [t.id, t.status, t.rounds])).toEqual([['T1', 'done', 1], ['T2', 'done', 1]]);
    expect(summary!.tasks[0]!.diff).toBe('2 files changed, 9 insertions(+)');
    expect(summary!.tasks[0]!.test).toEqual({ passed: true, report: 'all tests pass' });
    expect(summary!.costUsd).toBeGreaterThanOrEqual(0);
  });

  it('shows the last test result after a failing round', async () => {
    const { summary } = await seen({}, { tasks: [task('T1')], overrides: { 'tester:T1:1': testFails('boom') } });
    expect(summary!.tasks[0]).toMatchObject({ rounds: 2, test: { passed: true } });
  });

  it('lists a task whose tests never passed with its failing report', async () => {
    const { summary } = await seen({}, {
      tasks: [task('T1')], config: { maxReviewRounds: 0 },
      overrides: { 'tester:T1:1': testFails('expected 5, got 4') },
    });
    expect(summary!.needsHuman).toEqual(['T1']);
    expect(summary!.tasks[0]!.test).toEqual({ passed: false, report: 'expected 5, got 4' });
  });

  it('has no diff or merge command in a run without Git (the demo)', async () => {
    let summary: FinalSummary | null = null;
    const setup = await harness({
      tasks: [task('T1')], operator: { reviewFinal: async (s) => { summary = s; return 'approve'; } },
    });
    await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
    expect((summary as FinalSummary | null)?.mergeCommand).toBeNull();
    expect((summary as FinalSummary | null)?.tasks[0]!.diff).toBeNull();
  });

  it('never merges, and Relay has no way to ask for a merge or a push (AC-21)', async () => {
    const { calls } = await seen();
    const known = ['checkStartable', 'hideRelayFolder', 'prepare', 'commitAll', 'diffFor'];
    expect(calls.every((name) => known.includes(name))).toBe(true);
    expect('merge' in fakeWorkspace().workspace).toBe(false);
    expect('push' in fakeWorkspace().workspace).toBe(false);
  });

  it('keeps the run completed whether the operator approves or rejects', async () => {
    const rejected = await fullRun({ ...two, operator: { reviewFinal: async () => 'reject' } });
    expect(rejected.result.outcome).toBe('completed');
    expect(ofType(rejected.events, 'gate').at(-1)!.payload).toMatchObject({ gate: 'final', decision: 'reject' });
  });

  it('copes with a diff that cannot be read', async () => {
    // The Reviewer reads the diff once for each task. Only the summary after that fails.
    let reads = 0;
    const { summary, result } = await seen({
      diffFor: async (_dir, taskId) => {
        if (taskId === 'T2' && ++reads > 1) throw new Error('git failed');
        return DIFF;
      },
    });
    expect(result.outcome).toBe('completed');
    expect(summary!.tasks.map((t) => t.diff)).toEqual([DIFF.summary, null]);
  });
});

describe('resuming a full real run', () => {
  it('carries on after a failed Tester without building again (D32, D43)', async () => {
    const options: HarnessOptions = { tasks: [task('T1')] };
    const first = await harness({
      ...options,
      hold: async (call) => {
        if (call.role === 'tester') throw new Error('the tester crashed');
      },
    });
    const fake = fakeWorkspace();
    first.deps.workspace = fake.workspace;
    const paused = await startRun({ specPath: first.specPath, targetDir: first.targetDir }, first.deps);
    expect(paused.outcome).toBe('paused');
    expect(paused.state.message).toMatch(/tester:T1 failed: the tester crashed/);

    first.deps.runner = new FakeRunner(scriptFor(options));
    const resumed = await resumeRun({ targetDir: first.targetDir, runId: 'run-1' }, first.deps);
    expect(resumed.outcome).toBe('completed');
    const events = await readEvents(first.store, resumed.runDir);
    expect(startedAgents(events).filter((a) => a === 'builder:T1')).toHaveLength(1);
    expect(startedAgents(events).filter((a) => a === 'tester:T1')).toHaveLength(2);
    expect(fake.calls).toContain('builderStarted=true');
  });

  it('finishes from a cut after any event, keeping run.json equal to a rebuild', async () => {
    const full = await fullRun();
    for (let cut = 1; cut < full.events.length; cut++) {
      const again = await harness(two);
      again.deps.workspace = fakeWorkspace().workspace;
      const runDir = join(again.targetDir, '.relay', 'runs', 'run-1');
      const log = full.events.slice(0, cut).map((e) => `${JSON.stringify(e)}\n`).join('');
      await again.store.writeText(join(runDir, 'events.jsonl'), log);
      const result = await resumeRun({ targetDir: again.targetDir, runId: 'run-1' }, again.deps);
      expect(result.outcome, `cut after event ${cut}`).toBe('completed');
      const events = await readEvents(again.store, runDir);
      const saved = JSON.parse((await again.store.readText(join(runDir, 'run.json')))!) as unknown;
      expect(saved).toEqual(replay(events));
    }
  }, 120_000);
});
