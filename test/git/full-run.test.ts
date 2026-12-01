// AC-7, AC-21, AC-26, D50, D55: a full run through the real engine and real local Git.
// The FakeRunner plays the agents, with a wrapper that writes the files a Builder and a Tester would.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  FakeRunner, GitWorkspace, NodeStore, startRun,
  type AgentCall, type FinalSummary, type Runner,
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
  put(dir, 'package.json', '{ "name": "tip", "type": "module" }\n');
  put(dir, 'SPEC.md', SPEC);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'branch', 'side');
  return dir;
}

const refs = (dir: string) => git(dir, 'for-each-ref', '--format=%(refname) %(objectname)');
const outsideRelay = (dir: string) =>
  refs(dir).split('\n').filter((line) => !line.startsWith('refs/heads/relay/')).join('\n');

async function fullRun() {
  const dir = target();
  const options = { tasks: [task('T1'), task('T2', { dependsOn: ['T1'] })] };
  const fake = new FakeRunner(scriptFor(options), { hold: tick });
  const prompts: Array<{ role: string; prompt: string }> = [];
  const runner: Runner = {
    async *run(call: AgentCall, signal) {
      prompts.push({ role: call.role, prompt: call.prompt });
      if (call.role === 'builder') put(call.cwd, `src/${call.taskId}.js`, `export const ${call.taskId} = 1;\n`);
      if (call.role === 'tester') put(call.cwd, `test/${call.taskId}.test.js`, `import '../src/${call.taskId}.js';\n`);
      yield* fake.run(call, signal);
    },
  };
  let summary: FinalSummary | null = null;
  const operator = new ScriptedOperator({
    reviewFinal: async (s) => {
      summary = s;
      return 'approve';
    },
  });
  const before = { outside: outsideRelay(dir), main: git(dir, 'rev-parse', 'main'), side: git(dir, 'rev-parse', 'side') };
  const result = await startRun(
    { specPath: join(dir, 'SPEC.md'), targetDir: dir },
    {
      relayRoot: REPO_ROOT, runner, operator, store: new NodeStore(), workspace: new GitWorkspace(),
      newRunId: () => 'run-1',
    },
  );
  return { dir, result, before, prompts, summary: summary as FinalSummary | null };
}

describe('a full run in a real Git repo', () => {
  it('completes, with every commit on relay/integration and nothing else touched (AC-26)', async () => {
    const { dir, result, before } = await fullRun();
    expect(result.outcome).toBe('completed');
    expect(outsideRelay(dir)).toBe(before.outside);
    expect(git(dir, 'rev-parse', 'main')).toBe(before.main);
    expect(git(dir, 'rev-parse', 'side')).toBe(before.side);
    expect(git(dir, 'branch', '--show-current')).toBe('relay/integration');
    expect(git(dir, 'for-each-ref', '--format=%(refname)', 'refs/heads/relay/')).toBe('refs/heads/relay/integration');
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });

  it('commits the Builder\'s and the Tester\'s work for each task, in order (AC-7)', async () => {
    const { dir } = await fullRun();
    const subjects = git(dir, 'log', '--reverse', '--format=%s', 'main..relay/integration').split('\n');
    expect(subjects).toEqual(['T1: Task T1', 'T1: tests for Task T1', 'T2: Task T2', 'T2: tests for Task T2']);
    const bodies = git(dir, 'log', '--reverse', '--format=%B%x00', 'main..relay/integration').split('\0').filter((b) => b.trim());
    expect(bodies[0]).toMatch(/Relay-Task: T1\nRelay-Call: run-1 builder:T1:1/);
    expect(bodies[1]).toMatch(/Relay-Task: T1\nRelay-Call: run-1 tester:T1:1/);
    expect(existsSync(join(dir, 'src', 'T2.js'))).toBe(true);
    expect(existsSync(join(dir, 'test', 'T2.test.js'))).toBe(true);
  });

  it('gives the Reviewer the real diff of its task and no other', async () => {
    const { prompts } = await fullRun();
    const [first, second] = prompts.filter((p) => p.role === 'reviewer');
    expect(first!.prompt).toContain('+export const T1 = 1;');
    expect(first!.prompt).toContain('test/T1.test.js');
    expect(first!.prompt).not.toContain('T2.js');
    expect(second!.prompt).toContain('+export const T2 = 1;');
    expect(second!.prompt).not.toContain('T1.js');
  });

  it('shows the real diff stats and the merge command at Gate 2, and merges nothing (D50)', async () => {
    const { summary, dir, before } = await fullRun();
    expect(summary!.mergeCommand).toBe('git merge relay/integration');
    expect(summary!.tasks.map((t) => t.diff)).toEqual([
      expect.stringMatching(/2 files changed, 2 insertions\(\+\)/),
      expect.stringMatching(/2 files changed, 2 insertions\(\+\)/),
    ]);
    expect(git(dir, 'rev-parse', 'main')).toBe(before.main);
    expect(git(dir, 'log', '--format=%s', 'main').split('\n')).toEqual(['init']);
  });

  it('has no remote to push to, and never asks Git for one', async () => {
    const { dir } = await fullRun();
    expect(readFileSync(join(dir, '.git', 'config'), 'utf8')).not.toContain('[remote');
  });
});
