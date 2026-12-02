// AC-6, AC-7, AC-16, AC-19, AC-21, AC-26: a full run through the real engine and real local Git.
// The FakeRunner plays the agents, with a wrapper that writes the files each one would.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  FakeRunner, GitWorkspace, InterruptedError, NodeStore, parseEventLog, resumeRun, startRun,
  type AgentCall, type FinalSummary, type ProjectChecks, type Runner, type Task,
} from '../../packages/core/src/index.js';
import { ScriptedOperator, SPEC, scriptFor, tick } from '../../packages/core/test/support/harness.js';
import { task } from '../../packages/core/test/support/graphs.js';
import { put, removeTempDirs, REPO_ROOT, tempDir } from '../../packages/core/test/support/tmp.js';

afterAll(removeTempDirs);

const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir }).toString().trim();

function target(): string {
  const dir = tempDir();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'core.autocrlf', 'false');
  put(dir, 'package.json', '{ "name": "tip", "type": "module" }\n');
  put(dir, 'SPEC.md', SPEC);
  put(dir, 'shared.txt', 'one\ntwo\nthree\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'branch', 'side');
  return dir;
}

const refs = (dir: string) => git(dir, 'for-each-ref', '--format=%(refname) %(objectname)');
const outsideRelay = (dir: string) =>
  refs(dir).split('\n').filter((line) => !line.startsWith('refs/heads/relay/')).join('\n');

interface Options {
  tasks?: Task[];
  /** What the agent of this call writes into its folder. */
  work?: (call: AgentCall) => void;
  checks?: ProjectChecks;
}

const ordinary = (call: AgentCall) => {
  if (call.role === 'builder') put(call.cwd, `src/${call.taskId}.js`, `export const ${call.taskId} = ${call.attempt};\n`);
  if (call.role === 'tester') put(call.cwd, `test/${call.taskId}.test.js`, `import '../src/${call.taskId}.js';\n`);
};

async function fullRun({ tasks = [task('T1'), task('T2')], work = ordinary, checks }: Options = {}) {
  const dir = target();
  const fake = new FakeRunner(scriptFor({ tasks }), { hold: tick });
  const calls: AgentCall[] = [];
  const runner: Runner = {
    async *run(call: AgentCall, signal) {
      calls.push(call);
      work(call);
      yield* fake.run(call, signal);
    },
  };
  let summary: FinalSummary | null = null;
  const operator = new ScriptedOperator({
    reviewFinal: async (s) => {
      summary = s;
      return 'approve';
    },
    resolveNeedsHuman: async () => ({ action: 'stop' }),
  });
  const checked: string[] = [];
  const before = { outside: outsideRelay(dir), main: git(dir, 'rev-parse', 'main') };
  const result = await startRun(
    { specPath: join(dir, 'SPEC.md'), targetDir: dir },
    {
      relayRoot: REPO_ROOT, runner, operator, store: new NodeStore(), workspace: new GitWorkspace(),
      checks: checks ?? {
        run: async (where) => {
          checked.push(git(where, 'status', '--porcelain'));
          return { ok: true, output: 'passed' };
        },
      },
      newRunId: () => 'run-1',
    },
  );
  const events = parseEventLog(readFileSync(join(result.runDir, 'events.jsonl'), 'utf8')).events;
  return { dir, result, before, calls, checked, events, summary: summary as FinalSummary | null };
}

const read = (...parts: string[]) => readFileSync(join(...parts), 'utf8');

describe('a full run in a real Git repo', () => {
  it('merges every task into relay/integration and touches no other branch (AC-19, AC-26)', async () => {
    const { dir, result, before } = await fullRun();
    expect(result.outcome).toBe('completed');
    expect(outsideRelay(dir)).toBe(before.outside);
    expect(git(dir, 'rev-parse', 'main')).toBe(before.main);
    expect(git(dir, 'branch', '--show-current')).toBe('relay/integration');
    expect(git(dir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/relay/').split('\n')).toEqual([
      'relay/integration', 'relay/task-T1', 'relay/task-T2',
    ]);
    expect(git(dir, 'status', '--porcelain')).toBe('');
    for (const file of ['src/T1.js', 'src/T2.js', 'test/T1.test.js', 'test/T2.test.js']) {
      expect(existsSync(join(dir, file)), file).toBe(true);
    }
    const merges = git(dir, 'log', '--merges', '--format=%s', 'relay/integration').split('\n').sort();
    expect(merges).toEqual(['Merge T1: Task T1', 'Merge T2: Task T2']);
  });

  it('runs each task in its own worktree, and removes them once merged (AC-16)', async () => {
    const { dir, calls } = await fullRun();
    for (const call of calls.filter((c) => c.taskId)) {
      expect(call.cwd).toBe(join(dir, '.relay', 'worktrees', call.taskId!));
    }
    expect(existsSync(join(dir, '.relay', 'worktrees', 'T1'))).toBe(false);
    expect(git(dir, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('checks the merged result before committing it, once for each task', async () => {
    const { checked } = await fullRun();
    expect(checked).toHaveLength(2);
    for (const status of checked) expect(status).toMatch(/^A {2}src\//m);
  });

  it('gives each Reviewer the real diff of its own task', async () => {
    const { calls } = await fullRun();
    const reviewers = calls.filter((c) => c.role === 'reviewer');
    expect(reviewers).toHaveLength(2);
    for (const call of reviewers) {
      const other = call.taskId === 'T1' ? 'T2' : 'T1';
      expect(call.prompt).toContain(`+export const ${call.taskId} = 1;`);
      expect(call.prompt).not.toContain(`src/${other}.js`);
    }
  });

  it('shows real diff stats and the merge command at Gate 2, and leaves main alone (D50)', async () => {
    const { summary, dir, before } = await fullRun();
    expect(summary!.mergeCommand).toBe('git merge relay/integration');
    expect(summary!.tasks.map((t) => t.diff)).toEqual([
      expect.stringMatching(/2 files changed, 2 insertions\(\+\)/),
      expect.stringMatching(/2 files changed, 2 insertions\(\+\)/),
    ]);
    expect(git(dir, 'rev-parse', 'main')).toBe(before.main);
    expect(read(dir, '.git', 'config')).not.toContain('[remote');
  });

  it('sends a task back when the checks fail, and merges its second try (D64)', async () => {
    let runs = 0;
    const { dir, result, events } = await fullRun({
      tasks: [task('T1')],
      checks: { run: async () => (++runs === 1 ? { ok: false, output: 'wrong value' } : { ok: true, output: '' }) },
    });
    expect(result.outcome).toBe('completed');
    expect(events.filter((e) => e.type === 'merge')).toHaveLength(1);
    expect(read(dir, 'src', 'T1.js')).toBe('export const T1 = 2;\n');
    expect(git(dir, 'log', '--merges', '--format=%s', '--first-parent', 'relay/integration')).toBe('Merge T1: Task T1');
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });

  it('has the Integrator resolve a real conflict between two parallel tasks (D65)', async () => {
    const { dir, result, calls, before } = await fullRun({
      work: (call) => {
        if (call.role === 'builder') put(call.cwd, 'shared.txt', `one\nfrom ${call.taskId}\nthree\n`);
        if (call.role === 'integrator') put(call.cwd, 'shared.txt', 'one\nfrom both\nthree\n');
      },
    });
    const [integrator, ...more] = calls.filter((c) => c.role === 'integrator');
    expect(more).toEqual([]);
    expect(integrator!.editable).toEqual(['shared.txt']);
    expect(integrator!.cwd).toBe(dir);
    expect(result.outcome).toBe('completed');
    expect(read(dir, 'shared.txt')).toBe('one\nfrom both\nthree\n');
    expect(git(dir, 'status', '--porcelain')).toBe('');
    expect(git(dir, 'rev-parse', 'main')).toBe(before.main);
  });

  it('leaves nothing half merged when a conflict is not resolved (AC-24)', async () => {
    const { dir, result, events } = await fullRun({
      work: (call) => {
        // The Integrator changes nothing, so the markers stay.
        if (call.role !== 'builder') return;
        // A first try changes the shared line. A second try never touches the markers it was given.
        if (call.attempt === 1) put(call.cwd, 'shared.txt', `one\nfrom ${call.taskId}\nthree\n`);
        else put(call.cwd, 'other.txt', 'x\n');
      },
    });
    expect(events.some((e) => e.type === 'handoff' && e.payload.reason === 'integration failed')).toBe(true);
    expect(git(dir, 'status', '--porcelain')).toBe('');
    expect(read(dir, 'shared.txt')).not.toContain('<<<<<<<');
    expect(existsSync(join(dir, '.git', 'MERGE_HEAD'))).toBe(false);
    // The second task's Builder is handed markers it never resolves, so the run pauses.
    expect(result.outcome).toBe('paused');
    expect(result.state.message).toMatch(/conflict markers/);
  });
});

describe('killing a run and resuming it, on real Git (AC-6)', () => {
  const tasks = [task('T1'), task('T2', { dependsOn: ['T1'] })];

  /** Starts a run and stops it, as Ctrl+C would, when `when` first says so. */
  async function killed(when: (call: AgentCall) => boolean, checksStop = false) {
    const dir = target();
    const stop = new AbortController();
    const fake = new FakeRunner(scriptFor({ tasks }), { hold: tick });
    const calls: AgentCall[] = [];
    let armed = true;
    const runner: Runner = {
      async *run(call: AgentCall, signal) {
        calls.push(call);
        ordinary(call);
        if (armed && when(call)) {
          armed = false;
          // Half-written work is left behind, as a killed Builder would.
          put(call.cwd, 'half-done.txt', 'x\n');
          stop.abort();
          return;
        }
        yield* fake.run(call, signal);
      },
    };
    let kill = checksStop;
    const checks: ProjectChecks = {
      run: (_where, _commands, signal) => {
        if (!kill) return Promise.resolve({ ok: true, output: '' });
        kill = false;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('stopped')));
          setImmediate(() => stop.abort());
        });
      },
    };
    const deps = {
      relayRoot: REPO_ROOT, runner, operator: new ScriptedOperator(), store: new NodeStore(),
      workspace: new GitWorkspace(), checks, newRunId: () => 'run-1',
    };
    await expect(
      startRun({ specPath: join(dir, 'SPEC.md'), targetDir: dir }, { ...deps, signal: stop.signal }),
    ).rejects.toBeInstanceOf(InterruptedError);
    const before = calls.length;
    const resume = () => resumeRun({ targetDir: dir, runId: 'run-1' }, deps);
    return { dir, resume, after: () => calls.slice(before) };
  }

  const finishedCleanly = (dir: string) => {
    expect(git(dir, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(dir, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(git(dir, 'log', '--merges', '--format=%s', '--first-parent', 'relay/integration').split('\n').sort())
      .toEqual(['Merge T1: Task T1', 'Merge T2: Task T2']);
  };

  it('carries on in the same worktree after a kill during a Builder', async () => {
    const { dir, resume, after } = await killed((call) => call.callId === 'builder:T2:1');
    expect(existsSync(join(dir, '.relay', 'worktrees', 'T2', 'half-done.txt'))).toBe(true);
    const result = await resume();
    expect(result.outcome).toBe('completed');
    expect(after().filter((c) => c.taskId === 'T1')).toEqual([]);
    expect(existsSync(join(dir, 'half-done.txt'))).toBe(true);
    finishedCleanly(dir);
  });

  it('abandons the merge when killed during the checks, and redoes it', async () => {
    const { dir, resume, after } = await killed(() => false, true);
    expect(existsSync(join(dir, '.git', 'MERGE_HEAD'))).toBe(false);
    expect((await resume()).outcome).toBe('completed');
    expect(after().filter((c) => c.taskId === 'T1')).toEqual([]);
    finishedCleanly(dir);
  });

  it('redoes a merge that a hard kill left half done', async () => {
    const { dir, resume } = await killed(() => false, true);
    expect(await new GitWorkspace().startMerge(dir, 'T1', 'run-1')).toEqual({ status: 'ready' });
    expect((await resume()).outcome).toBe('completed');
    finishedCleanly(dir);
  });
});
