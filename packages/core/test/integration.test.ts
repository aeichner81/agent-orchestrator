// AC-3, AC-14, AC-15, AC-16, AC-19, AC-23, AC-24, D58, D60, D62-D66: worktrees, parallel tasks and
// integration, with the FakeRunner, a fake workspace and fake checks.
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  InterruptedError, replay, resumeRun, startRun,
  type AgentCall, type ProjectChecks, type Runner, type Workspace,
} from '../src/index.js';
import { harness, readEvents, tick, type HarnessOptions } from './support/harness.js';
import { task } from './support/graphs.js';
import { ofType, peakAgents, startedAgents } from './support/timeline.js';
import { removeTempDirs } from './support/tmp.js';
import { fakeWorkspace, passingChecks, treeOf } from './support/workspace.js';

afterAll(removeTempDirs);

const one: HarnessOptions = { tasks: [task('T1')] };
const chain: HarnessOptions = { tasks: [task('T1'), task('T2', { dependsOn: ['T1'] })] };
const four: HarnessOptions = { tasks: [task('T1'), task('T2'), task('T3'), task('T4')] };

interface Setup {
  options?: HarnessOptions;
  workspace?: Partial<Workspace>;
  checks?: ProjectChecks;
  wrap?: (runner: Runner) => Runner;
  signal?: AbortSignal;
}

async function prepared({ options = one, workspace, checks, wrap, signal }: Setup = {}) {
  const setup = await harness(options);
  const fake = fakeWorkspace(workspace);
  const checkLog: string[] = [];
  setup.deps.workspace = fake.workspace;
  setup.deps.checks = checks ?? passingChecks(checkLog);
  if (wrap) setup.deps.runner = wrap(setup.deps.runner);
  if (signal) setup.deps.signal = signal;
  const start = () => startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
  return { ...setup, ...fake, checkLog, start };
}

async function run(setup: Setup = {}) {
  const all = await prepared(setup);
  const result = await all.start();
  const events = await readEvents(all.store, result.runDir);
  return { ...all, result, events };
}

const callsOf = (calls: AgentCall[], role: string) => calls.filter((c) => c.role === role);

describe('each task has its own worktree (AC-16)', () => {
  it('runs the Builder, Tester and Reviewer in the task\'s folder, and the others in the target', async () => {
    const { runner, targetDir } = await run({ options: chain });
    for (const call of runner.calls) {
      const expected = call.taskId ? treeOf(targetDir, call.taskId) : targetDir;
      expect(call.cwd, call.callId).toBe(expected);
    }
  });

  it('gives each worktree a copy of the spec, and keeps the original protected (D66)', async () => {
    const { runner, targetDir, store, specPath } = await run();
    const builder = callsOf(runner.calls, 'builder')[0]!;
    const copy = join(treeOf(targetDir, 'T1'), '.relay', 'spec.md');
    expect(builder.input.specPath).toBe(copy);
    expect(builder.prompt).toContain(copy);
    expect(await store.readText(copy)).toBe(await store.readText(specPath));
    expect(builder.protectedPaths).toContain(specPath);
  });

  it('points a task at the CLAUDE.md in its own folder (AC-32)', async () => {
    const all = await prepared();
    await all.store.writeText(join(all.targetDir, 'CLAUDE.md'), '# Rules');
    await all.start();
    const builder = callsOf(all.runner.calls, 'builder')[0]!;
    const inTree = join(treeOf(all.targetDir, 'T1'), 'CLAUDE.md');
    expect(builder.input.projectRules).toBe(inTree);
    expect(await all.store.readText(inTree)).toBe('# Rules');
  });

  it('commits the Builder\'s and Tester\'s work on the task branch', async () => {
    const { commits, targetDir } = await run();
    expect(commits.map((c) => [c.dir, c.branch])).toEqual([
      [treeOf(targetDir, 'T1'), 'relay/task-T1'],
      [treeOf(targetDir, 'T1'), 'relay/task-T1'],
    ]);
  });

  it('creates no worktree when the plan is rejected (AC-14)', async () => {
    const all = await prepared();
    all.operator.reviewPlan = async () => 'reject';
    await all.start();
    expect(all.calls.filter((c) => c.startsWith('openTask'))).toEqual([]);
  });
});

describe('parallel tasks (AC-3, D60)', () => {
  it('builds independent tasks at the same time, never more than maxParallel', async () => {
    const { events, result } = await run({ options: four });
    expect(result.state.config.maxParallel).toBe(2);
    expect(peakAgents(events, 'builder')).toBe(2);
    expect(peakAgents(events, 'builder', 'tester', 'reviewer')).toBeLessThanOrEqual(2);
    expect(result.outcome).toBe('completed');
  });

  it('never lets two merges overlap', async () => {
    const log: string[] = [];
    let open = 0;
    let peak = 0;
    await run({
      options: four,
      workspace: {
        startMerge: async (_dir, taskId) => {
          peak = Math.max(peak, ++open);
          log.push(`start ${taskId}`);
          return { status: 'ready' };
        },
        commitMerge: async () => {
          open--;
          return 'abcdef1234567';
        },
      },
      checks: {
        run: async () => {
          await tick();
          return { ok: true, output: '' };
        },
      },
    });
    expect(peak).toBe(1);
    expect(log).toHaveLength(4);
  });

  it('starts a dependent task only after its dependency is merged (AC-15)', async () => {
    const { events, calls } = await run({ options: chain });
    const merged = events.findIndex((e) => e.type === 'merge' && e.taskId === 'T1');
    const started = events.findIndex((e) => e.type === 'agent_started' && e.taskId === 'T2');
    expect(merged).toBeGreaterThan(0);
    expect(started).toBeGreaterThan(merged);
    expect(calls.indexOf('closeTask:T1')).toBeLessThan(calls.indexOf('openTask:T2'));
  });
});

describe('integration by Relay (AC-19, D58, D63)', () => {
  it('merges, runs the checks, commits and removes the worktree, with no model call', async () => {
    const { runner, calls, merges, checkLog, events, targetDir, result } = await run();
    expect(callsOf(runner.calls, 'integrator')).toEqual([]);
    const order = calls.filter((c) => /^(startMerge|commitMerge|closeTask|abortMerge)/.test(c));
    expect(order).toEqual(['startMerge:T1', 'commitMerge', 'closeTask:T1']);
    expect(checkLog).toEqual([`checks:${targetDir}`]);
    expect(merges[0]!.message).toMatch(/Relay-Task: T1\nRelay-Merge: run-1 T1/);
    expect(ofType(events, 'merge')[0]!.payload).toMatchObject({ branch: 'relay/task-T1', into: 'relay/integration' });
    const started = ofType(events, 'agent_started').find((e) => e.payload.role === 'integrator')!;
    expect(started.payload.model).toBe('relay');
    expect(result.state.tasks.T1?.status).toBe('done');
    expect(result.state.integrate).toBe('relay');
  });

  it('abandons a merge whose checks fail and sends the task back with the output (D64)', async () => {
    let runs = 0;
    const { calls, runner, events, result, merges } = await run({
      checks: { run: async () => (++runs === 1 ? { ok: false, output: 'FAIL total is wrong' } : { ok: true, output: '' }) },
    });
    expect(calls.filter((c) => c === 'abortMerge')).toHaveLength(1);
    expect(merges).toHaveLength(1);
    const back = ofType(events, 'handoff').find((e) => e.payload.from === 'integrator:T1')!;
    expect(back.payload).toMatchObject({ to: 'builder:T1', rejection: true });
    expect(back.payload.details.join('\n')).toContain('FAIL total is wrong');
    const builders = callsOf(runner.calls, 'builder');
    expect(builders[1]!.prompt).toMatch(/Integration failed[\s\S]*FAIL total is wrong/);
    expect(calls.indexOf('updateTask:T1')).toBeGreaterThan(calls.indexOf('abortMerge'));
    expect(result.state.tasks.T1?.history.map((r) => r.by)).toEqual(['integrator']);
    expect(result.outcome).toBe('completed');
  });

  it('counts a failed integration as a round, and keeps the worktree of a task that needs a human (D62)', async () => {
    const { result, calls } = await run({
      options: { tasks: [task('T1')], config: { maxReviewRounds: 0 } },
      checks: { run: async () => ({ ok: false, output: 'broken' }) },
    });
    expect(result.state.tasks.T1?.status).toBe('needs_human');
    expect(calls).not.toContain('closeTask:T1');
  });

  it('does not run the checks again for a merge it already made (D67)', async () => {
    const { checkLog, merges, result } = await run({ workspace: { startMerge: async () => ({ status: 'already' }) } });
    expect(checkLog).toEqual([]);
    expect(merges).toEqual([]);
    expect(result.outcome).toBe('completed');
  });

  it('pauses, with the merge abandoned, if the checks cannot be run', async () => {
    const { result, calls } = await run({
      checks: {
        run: async () => {
          throw new Error('npm could not be started');
        },
      },
    });
    expect(result.outcome).toBe('paused');
    expect(result.state.message).toContain('npm could not be started');
    expect(calls).toContain('abortMerge');
  });

  it('abandons the merge when interrupted during the checks (AC-24)', async () => {
    const stop = new AbortController();
    const all = await prepared({
      signal: stop.signal,
      checks: {
        run: (_dir, _commands, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('stopped')));
            setImmediate(() => stop.abort());
          }),
      },
    });
    await expect(all.start()).rejects.toBeInstanceOf(InterruptedError);
    expect(all.calls).toContain('abortMerge');
    expect(all.calls).not.toContain('commitMerge');
  });
});

describe('a merge conflict (AC-19, AC-23, D65)', () => {
  const conflict: Partial<Workspace> = { startMerge: async () => ({ status: 'conflict', files: ['src/tip.js'] }) };

  it('calls the Integrator in the target, allowed to edit only the conflicted files', async () => {
    const { runner, targetDir, merges, checkLog, events } = await run({ workspace: conflict });
    const [integrator] = callsOf(runner.calls, 'integrator');
    expect(integrator!.cwd).toBe(targetDir);
    expect(integrator!.editable).toEqual(['src/tip.js']);
    expect(integrator!.prompt).toContain('src/tip.js');
    expect(integrator!.definition.model).toBe('sonnet');
    for (const other of runner.calls.filter((c) => c.role !== 'integrator')) expect(other.editable).toEqual([]);
    expect(checkLog).toHaveLength(1);
    expect(merges[0]!.resolved).toEqual(['src/tip.js']);
    expect(ofType(events, 'message').some((e) => /conflict.*src\/tip\.js/i.test(e.payload.text))).toBe(true);
  });

  it.each<[string, Setup]>([
    ['the Integrator cannot resolve it', {
      workspace: conflict,
      options: { tasks: [task('T1')], config: { maxReviewRounds: 0 }, overrides: { 'integrator:T1:1': { kind: 'integrate', merged: false, output: 'both sides rewrote tip' } } },
    }],
    ['markers are left in a file', {
      workspace: { ...conflict, conflictsLeft: async () => ['src/tip.js'] },
      options: { tasks: [task('T1')], config: { maxReviewRounds: 0 } },
    }],
  ])('sends the task back if %s', async (_name, setup) => {
    const { result, calls, merges, events } = await run(setup);
    expect(merges).toEqual([]);
    expect(calls).toContain('abortMerge');
    expect(result.state.tasks.T1?.status).toBe('needs_human');
    const back = ofType(events, 'handoff').find((e) => e.payload.from === 'integrator:T1')!;
    expect(back.payload.details.join('\n')).toContain('src/tip.js');
  });

  it('tells the Builder which files to resolve after bringing its branch up to date', async () => {
    let failed = false;
    const { runner } = await run({
      workspace: { updateTask: async () => ({ conflicts: ['src/tip.js'] }) },
      checks: {
        run: async () => {
          const ok = failed;
          failed = true;
          return { ok, output: 'broken' };
        },
      },
    });
    const second = callsOf(runner.calls, 'builder')[1]!;
    expect(second.prompt).toMatch(/conflict markers[\s\S]*src\/tip\.js/);
  });

  it('pauses if the Builder leaves the markers in', async () => {
    const { result, commits } = await run({
      workspace: { updateTask: async () => ({ conflicts: ['src/tip.js'] }), conflictsLeft: async () => ['src/tip.js'] },
      checks: { run: async () => ({ ok: false, output: 'broken' }) },
    });
    expect(result.outcome).toBe('paused');
    expect(result.state.message).toMatch(/conflict markers/);
    expect(commits.filter((c) => c.marker.includes('builder:T1:2'))).toEqual([]);
  });
});

describe('what a run needs', () => {
  it('needs the checks as well as the workspace', async () => {
    const all = await prepared();
    delete all.deps.checks;
    await expect(all.start()).rejects.toThrow(/checks/i);
  });

  it('leaves the demo as it was: the scripted Integrator, and no Git', async () => {
    const setup = await harness(one);
    const result = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
    const events = await readEvents(setup.store, result.runDir);
    expect(startedAgents(events)).toContain('integrator:T1');
    expect(callsOf(setup.runner.calls, 'integrator')).toHaveLength(1);
    expect(result.state.integrate).toBe('run');
  });
});

describe('resuming a parallel run (AC-6)', () => {
  const options: HarnessOptions = { tasks: [task('T1'), task('T2'), task('T3', { dependsOn: ['T1'] })] };
  /** The first merge fails its checks, so the log has a task going round again. */
  const flaky = (): ProjectChecks => {
    let runs = 0;
    return { run: async () => (++runs === 1 ? { ok: false, output: 'broken' } : { ok: true, output: '' }) };
  };

  it('finishes from a cut after any event, and never builds a Done task again', async () => {
    const full = await run({ options, checks: flaky() });
    expect(full.result.outcome).toBe('completed');
    for (let cut = 1; cut < full.events.length; cut++) {
      const again = await prepared({ options });
      const runDir = join(again.targetDir, '.relay', 'runs', 'run-1');
      const log = full.events.slice(0, cut).map((e) => `${JSON.stringify(e)}\n`).join('');
      await again.store.writeText(join(runDir, 'events.jsonl'), log);
      await again.store.writeText(join(runDir, 'spec.md'), (await full.store.readText(join(full.result.runDir, 'spec.md')))!);
      const result = await resumeRun({ targetDir: again.targetDir, runId: 'run-1' }, again.deps);
      expect(result.outcome, `cut after event ${cut}`).toBe('completed');
      const events = await readEvents(again.store, runDir);
      const saved = JSON.parse((await again.store.readText(join(runDir, 'run.json')))!) as unknown;
      expect(saved).toEqual(replay(events));
      const done = new Set(
        full.events.slice(0, cut).flatMap((e) => (e.type === 'task_status' && e.payload.status === 'done' ? [e.taskId] : [])),
      );
      for (const call of again.runner.calls) expect(done.has(call.taskId!), `cut ${cut}: ${call.callId}`).toBe(false);
    }
  }, 120_000);
});
