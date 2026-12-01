// AC-10, AC-11, AC-25, AC-32, D33: the flow of a real run, with the FakeRunner and a fake workspace.
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  replay, resumeRun, startRun, type RunnerEvent, type Workspace,
} from '../src/index.js';
import { harness, readEvents, type HarnessOptions } from './support/harness.js';
import { task } from './support/graphs.js';
import { ofType, startedAgents } from './support/timeline.js';
import { put, removeTempDirs } from './support/tmp.js';

afterAll(removeTempDirs);

function fakeWorkspace(overrides: Partial<Workspace> = {}) {
  const calls: string[] = [];
  const messages: Array<{ message: string; marker: string }> = [];
  const methods: Workspace = {
    checkStartable: async () => {},
    checkResumable: async (_dir, options) => {
      calls.push(`builderStarted=${options.builderStarted}`);
    },
    hideRelayFolder: async () => {},
    prepare: async () => {},
    commitAll: async (_dir, message, marker) => {
      messages.push({ message, marker });
      return 'abcdef1234567890';
    },
    diffFor: async () => ({ summary: '', stat: '', patch: '' }),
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
  return { workspace, calls, messages };
}

const three: HarnessOptions = {
  tasks: [task('T1'), task('T2', { dependsOn: ['T1'] }), task('T3')],
  questions: ['Which currency?'],
};

async function realRun(
  options: HarnessOptions = three,
  workspaceOverrides: Partial<Workspace> = {},
  files: Record<string, string> = {},
) {
  const setup = await harness(options);
  const fake = fakeWorkspace(workspaceOverrides);
  for (const [name, content] of Object.entries(files)) {
    await setup.store.writeText(join(setup.targetDir, name), content);
  }
  setup.deps.workspace = fake.workspace;
  const start = () =>
    startRun(
      { specPath: setup.specPath, targetDir: setup.targetDir, scope: 'first_task', cliVersion: '2.1.328' },
      setup.deps,
    );
  return { ...setup, ...fake, workspaceCalls: fake.calls, start };
}

async function finished(...args: Parameters<typeof realRun>) {
  const setup = await realRun(...args);
  const result = await setup.start();
  const events = await readEvents(setup.store, result.runDir);
  return { ...setup, result, events };
}

describe('a Phase 2 real run', () => {
  it('starts with run_started, which records the CLI version (AC-10)', async () => {
    const { events, result } = await finished();
    expect(events[0]).toMatchObject({
      type: 'run_started', payload: { runId: result.runId, scope: 'first_task', cliVersion: '2.1.328' },
    });
  });

  it('asks the questions, plans, builds one task and stops (D33)', async () => {
    const { events, result, operator } = await finished();
    expect(startedAgents(events)).toEqual(['analyst', 'planner', 'builder:T1']);
    expect(result.outcome).toBe('built_one_task');
    expect(result.state.tasks.T1?.status).toBe('building');
    expect(result.state.tasks.T3?.status).toBe('queued');
    expect(result.state.message).toMatch(/T1.*not been tested or reviewed.*Not started: T2, T3/s);
    expect(operator.log).toEqual(['askQuestion', 'reviewPlan']);
    expect(ofType(events, 'gate').map((e) => e.payload.gate)).toEqual(['plan']);
    expect(ofType(events, 'verdict')).toEqual([]);
  });

  it('runs one task at a time, whatever the config says', async () => {
    const { result } = await finished({ ...three, config: { maxParallel: 4 } });
    expect(result.state.config.maxParallel).toBe(1);
  });

  it('refuses before writing anything if the target is not ready (AC-25)', async () => {
    const setup = await realRun(three, {
      checkStartable: async () => {
        throw new Error('The target has uncommitted changes.');
      },
    });
    const before = [...setup.store.files.keys()];
    await expect(setup.start()).rejects.toThrow(/uncommitted changes/);
    expect([...setup.store.files.keys()]).toEqual(before);
    expect(setup.runner.calls).toEqual([]);
    expect(setup.workspaceCalls).toEqual(['checkStartable']);
  });

  it('needs a workspace', async () => {
    const setup = await realRun();
    delete setup.deps.workspace;
    await expect(setup.start()).rejects.toThrow(/workspace/i);
  });

  it('switches branch only when the Builder is about to start (AC-14)', async () => {
    const approved = await finished();
    expect(approved.workspaceCalls).toEqual(['checkStartable', 'hideRelayFolder', 'prepare', 'commitAll']);
    const rejected = await finished({ ...three, operator: { reviewPlan: async () => 'reject' } });
    expect(rejected.workspaceCalls).toEqual(['checkStartable', 'hideRelayFolder']);
  });

  it('commits the Builder\'s work before recording that it finished (D39)', async () => {
    const { events, messages, runner } = await finished();
    expect(messages).toEqual([{ message: expect.stringMatching(/^T1: /), marker: 'Relay-Call: run-1 builder:T1:1' }]);
    expect(messages[0]!.message).toContain(messages[0]!.marker);
    const note = events.findIndex((e) => e.type === 'message' && /Committed abcdef1/.test(e.payload.text));
    const done = events.findIndex((e) => e.type === 'agent_finished' && e.taskId === 'T1');
    expect(note).toBeGreaterThan(0);
    expect(note).toBeLessThan(done);
    expect(runner.calls.at(-1)?.role).toBe('builder');
  });

  it('pauses if the Builder changed nothing (D39)', async () => {
    const { result, events } = await finished(three, { commitAll: async () => null });
    expect(result.outcome).toBe('paused');
    expect(result.state.message).toMatch(/changed nothing/);
    expect(ofType(events, 'agent_finished').map((e) => e.payload.role)).toEqual(['analyst', 'planner']);
  });

  it.each(['prepare', 'commitAll'] as const)('pauses if %s fails', async (name) => {
    const { result } = await finished(three, {
      [name]: async () => {
        throw new Error('git failed: disk full');
      },
    });
    expect(result.outcome).toBe('paused');
    expect(result.state.message).toMatch(/disk full/);
  });

  it('gives every agent a copy of the spec inside the run folder (D40)', async () => {
    const { runner, store, result, specPath } = await finished();
    const copy = join(result.runDir, 'spec.md');
    expect(await store.readText(copy)).toBe(await store.readText(specPath));
    for (const call of runner.calls) {
      expect(call.input.specPath).toBe(copy);
      expect(call.prompt).toContain(copy);
      expect(call.protectedPaths).toEqual([specPath]);
      expect(call.runDir).toBe(result.runDir);
    }
  });

  it('tells every agent to read the target\'s CLAUDE.md (AC-32)', async () => {
    const { runner } = await finished(three, {}, { 'CLAUDE.md': '# Rules' });
    expect(runner.calls.length).toBe(3);
    for (const call of runner.calls) expect(call.prompt).toMatch(/Read CLAUDE\.md.*follow/s);
  });

  it('does not mention CLAUDE.md when the target has none', async () => {
    const { runner } = await finished();
    for (const call of runner.calls) expect(call.prompt).not.toContain('CLAUDE.md');
  });

  it('logs a blocked tool call and carries on (AC-5, AC-22)', async () => {
    const setup = await realRun();
    const inner = setup.deps.runner;
    setup.deps.runner = {
      async *run(call, signal) {
        if (call.role === 'builder') {
          const blocked: RunnerEvent = {
            type: 'tool_blocked', tool: 'Bash', summary: 'git push', reason: 'Relay guard: git push is blocked',
          };
          yield blocked;
        }
        yield* inner.run(call, signal);
      },
    };
    const result = await setup.start();
    const events = await readEvents(setup.store, result.runDir);
    expect(ofType(events, 'error')).toEqual([
      expect.objectContaining({
        agent: 'builder:T1', taskId: 'T1',
        payload: {
          kind: 'tool_blocked', message: 'Blocked Bash: Relay guard: git push is blocked',
          errors: ['git push'], source: null,
        },
      }),
    ]);
    expect(result.outcome).toBe('built_one_task');
    const report = await setup.store.readText(join(result.runDir, 'REPORT.md'));
    expect(report).toMatch(/Blocked Bash: Relay guard: git push is blocked/);
  });

  it('says in the report that the work was not checked', async () => {
    const { store, result } = await finished();
    const report = await store.readText(join(result.runDir, 'REPORT.md'));
    expect(report).toMatch(/Outcome: built_one_task/);
    expect(report).toMatch(/not been tested or reviewed/);
  });
});

describe('resuming a real run (D43)', () => {
  const paused = () => finished(three, { commitAll: async () => null });

  it('checks the target first, knowing whether a Builder had started', async () => {
    const run = await paused();
    const fake = fakeWorkspace();
    run.deps.workspace = fake.workspace;
    const result = await resumeRun({ targetDir: run.targetDir, runId: 'run-1' }, run.deps);
    expect(fake.calls.slice(0, 2)).toEqual(['checkResumable', 'builderStarted=true']);
    expect(result.outcome).toBe('built_one_task');
  });

  it('changes nothing if the target is not ready', async () => {
    const run = await paused();
    run.deps.workspace = fakeWorkspace({
      checkResumable: async () => {
        throw new Error('Switch the target to relay/integration before resuming.');
      },
    }).workspace;
    const log = join(run.result.runDir, 'events.jsonl');
    const before = await run.store.readText(log);
    await expect(resumeRun({ targetDir: run.targetDir, runId: 'run-1' }, run.deps)).rejects.toThrow(/Switch/);
    expect(await run.store.readText(log)).toBe(before);
  });

  it('finishes from a cut after any event, keeping run.json equal to a rebuild', async () => {
    const full = await finished();
    for (let cut = 1; cut < full.events.length; cut++) {
      const again = await realRun();
      const runDir = join(again.targetDir, '.relay', 'runs', 'run-1');
      const log = full.events.slice(0, cut).map((e) => `${JSON.stringify(e)}\n`).join('');
      await again.store.writeText(join(runDir, 'events.jsonl'), log);
      const result = await resumeRun({ targetDir: again.targetDir, runId: 'run-1' }, again.deps);
      expect(result.outcome, `cut after event ${cut}`).toBe('built_one_task');
      const events = await readEvents(again.store, runDir);
      const saved = JSON.parse((await again.store.readText(join(runDir, 'run.json')))!) as unknown;
      expect(saved).toEqual(replay(events));
    }
  }, 30_000);
});

describe('a run with every task (demo)', () => {
  it('needs no workspace, and still works with a CLAUDE.md', async () => {
    const setup = await harness({ tasks: [task('T1')] });
    put(setup.targetDir, 'unused.txt', '');
    const result = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
    expect(result.outcome).toBe('completed');
    expect(result.state.scope).toBe('all');
  });
});
