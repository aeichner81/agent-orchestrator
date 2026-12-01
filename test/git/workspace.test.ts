// AC-10, AC-21, AC-25, AC-26: real local Git, in temp folders with spaces.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { GitWorkspace, INTEGRATION_BRANCH } from '../../packages/core/src/git/workspace.js';
import { put, removeTempDirs, tempDir } from '../../packages/core/test/support/tmp.js';

afterAll(removeTempDirs);

const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir }).toString().trim();

function repo(options: { commit?: boolean } = {}): string {
  const dir = tempDir();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  if (options.commit ?? true) {
    put(dir, 'README.md', 'hello\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');
  }
  return dir;
}

const refs = (dir: string) => git(dir, 'for-each-ref', '--format=%(refname) %(objectname)');
const outsideRelay = (dir: string) =>
  refs(dir).split('\n').filter((line) => !line.startsWith('refs/heads/relay/')).join('\n');
const workspace = new GitWorkspace();

describe('checking a target before a run (AC-25)', () => {
  it('accepts a clean repo', async () => {
    await expect(workspace.checkStartable(repo())).resolves.toBeUndefined();
  });

  it.each<[string, (dir: string) => void, RegExp]>([
    ['a changed file', (dir) => put(dir, 'README.md', 'changed\n'), /uncommitted changes.*README\.md/s],
    ['a new file', (dir) => put(dir, 'new file.txt', 'x'), /uncommitted changes.*new file\.txt/s],
    ['a staged file', (dir) => { put(dir, 'a.txt', 'x'); git(dir, 'add', 'a.txt'); }, /uncommitted changes/],
    ['a deleted file', (dir) => rmSync(join(dir, 'README.md')), /uncommitted changes/],
  ])('refuses %s, and changes nothing', async (_name, dirty, message) => {
    const dir = repo();
    dirty(dir);
    const before = [refs(dir), git(dir, 'status', '--porcelain'), git(dir, 'branch', '--show-current')];
    const exclude = readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8');
    await expect(workspace.checkStartable(dir)).rejects.toThrow(message);
    expect([refs(dir), git(dir, 'status', '--porcelain'), git(dir, 'branch', '--show-current')]).toEqual(before);
    expect(readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8')).toBe(exclude);
    expect(existsSync(join(dir, '.relay'))).toBe(false);
  });

  it('ignores Relay\'s own folder', async () => {
    const dir = repo();
    put(dir, '.relay/runs/old/events.jsonl', 'x');
    await expect(workspace.checkStartable(dir)).resolves.toBeUndefined();
  });

  it('refuses a folder that is not a Git repo', async () => {
    await expect(workspace.checkStartable(tempDir())).rejects.toThrow(/not a git repository/i);
  });

  it('refuses a repo with no commit', async () => {
    await expect(workspace.checkStartable(repo({ commit: false }))).rejects.toThrow(/no commit/i);
  });

  it('refuses a folder inside a repo', async () => {
    const dir = repo();
    put(dir, 'sub/a.txt', 'x');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'sub');
    await expect(workspace.checkStartable(join(dir, 'sub'))).rejects.toThrow(/top folder/i);
  });

  it.each(['.claude/settings.json', '.claude/settings.local.json', '.mcp.json'])(
    'refuses a target with %s (D42)',
    async (file) => {
      const dir = repo();
      put(dir, file, '{}');
      git(dir, 'add', '-A', '-f');
      git(dir, 'commit', '-q', '-m', 'settings');
      await expect(workspace.checkStartable(dir)).rejects.toThrow(file);
    },
  );

  it('refuses a relay/integration branch that lacks the current commit', async () => {
    const dir = repo();
    git(dir, 'branch', INTEGRATION_BRANCH);
    put(dir, 'later.txt', 'x');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'later');
    await expect(workspace.checkStartable(dir)).rejects.toThrow(/relay\/integration/);
  });
});

describe('the integration branch and commits (AC-21, AC-26)', () => {
  it('creates the branch from HEAD and hides .relay/ without touching tracked files', async () => {
    const dir = repo();
    const head = git(dir, 'rev-parse', 'HEAD');
    const before = outsideRelay(dir);
    await workspace.prepare(dir);
    await workspace.prepare(dir);
    expect(git(dir, 'branch', '--show-current')).toBe(INTEGRATION_BRANCH);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(outsideRelay(dir)).toBe(before);
    put(dir, '.relay/answers.md', 'x');
    expect(git(dir, 'status', '--porcelain')).toBe('');
    const lines = readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8').split(/\r?\n/);
    expect(lines.filter((line) => line === '.relay/')).toHaveLength(1);
  });

  it('switches to a branch that already contains HEAD', async () => {
    const dir = repo();
    await workspace.prepare(dir);
    git(dir, 'switch', '-q', 'main');
    await workspace.checkStartable(dir);
    await workspace.prepare(dir);
    expect(git(dir, 'branch', '--show-current')).toBe(INTEGRATION_BRANCH);
  });

  it('commits every change on relay/integration only', async () => {
    const dir = repo();
    const before = outsideRelay(dir);
    await workspace.prepare(dir);
    put(dir, 'src/tip tool.js', 'x');
    put(dir, 'README.md', 'changed\n');
    put(dir, '.relay/answers.md', 'x');
    const sha = await workspace.commitAll(dir, 'T1: build the tip', 'build the tip');
    expect(sha).toBe(git(dir, 'rev-parse', INTEGRATION_BRANCH));
    expect(git(dir, 'show', '--name-only', '--format=%s', 'HEAD').split('\n').filter(Boolean)).toEqual([
      'T1: build the tip', 'README.md', 'src/tip tool.js',
    ]);
    expect(outsideRelay(dir)).toBe(before);
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });

  it('returns null when there is nothing to commit', async () => {
    const dir = repo();
    await workspace.prepare(dir);
    expect(await workspace.commitAll(dir, 'nothing', 'nothing')).toBeNull();
  });

  it('finds the commit a call already made, so a killed run can resume', async () => {
    const dir = repo();
    await workspace.prepare(dir);
    put(dir, 'a.txt', 'x');
    const marker = 'Relay-Call: run-1 builder:T1:1';
    const sha = await workspace.commitAll(dir, 'T1: a (' + marker + ')', marker);
    expect(await workspace.commitAll(dir, 'T1: a (' + marker + ')', marker)).toBe(sha);
    expect(await workspace.commitAll(dir, 'other', 'Relay-Call: run-2 builder:T1:1')).toBeNull();
  });

  it('refuses to commit on any other branch', async () => {
    const dir = repo();
    const before = refs(dir);
    put(dir, 'a.txt', 'x');
    await expect(workspace.commitAll(dir, 'no', 'no')).rejects.toThrow(/relay\/integration/);
    expect(refs(dir)).toBe(before);
  });

  it('does not run the target\'s Git hooks (D39)', async () => {
    const dir = repo();
    await workspace.prepare(dir);
    for (const name of ['pre-commit', 'commit-msg', 'post-commit']) {
      const hook = put(dir, `.git/hooks/${name}`, '#!/bin/sh\necho ran >> hook-ran.txt\nexit 1\n');
      chmodSync(hook, 0o755);
    }
    put(dir, 'a.txt', 'x');
    expect(await workspace.commitAll(dir, 'with hooks present', 'hooks')).not.toBeNull();
    expect(existsSync(join(dir, 'hook-ran.txt'))).toBe(false);
  });
});

describe('what a task changed (D55)', () => {
  const commitTask = async (dir: string, taskId: string, file: string, content: string, call: string) => {
    put(dir, file, content);
    const marker = `Relay-Call: run-1 ${call}`;
    await workspace.commitAll(dir, `${taskId}: work\n\nRelay-Task: ${taskId}\n${marker}`, marker);
  };

  it('covers the Builder\'s and the Tester\'s commits of one task, and no other task', async () => {
    const dir = repo();
    await workspace.prepare(dir);
    await commitTask(dir, 'T1', 'src/one.js', 'export const one = 1;\n', 'builder:T1:1');
    await commitTask(dir, 'T1', 'test/one.test.js', 'import "../src/one.js";\n', 'tester:T1:1');
    await commitTask(dir, 'T2', 'src/two.js', 'export const two = 2;\n', 'builder:T2:1');
    const one = await workspace.diffFor(dir, 'T1');
    expect(one.summary).toMatch(/2 files? changed/);
    expect(one.stat).toContain('src/one.js');
    expect(one.stat).toContain('test/one.test.js');
    expect(one.patch).toContain('+export const one = 1;');
    expect(one.patch).not.toContain('two.js');
    const two = await workspace.diffFor(dir, 'T2');
    expect(two.patch).toContain('+export const two = 2;');
    expect(two.patch).not.toContain('one.js');
  });

  it('is empty for a task with no commits', async () => {
    const dir = repo();
    await workspace.prepare(dir);
    expect(await workspace.diffFor(dir, 'T9')).toEqual({ summary: '', stat: '', patch: '' });
  });

  it('does not match a longer task ID', async () => {
    const dir = repo();
    await workspace.prepare(dir);
    await commitTask(dir, 'T10', 'src/ten.js', 'x\n', 'builder:T10:1');
    expect((await workspace.diffFor(dir, 'T1')).patch).toBe('');
  });

  it('leaves the branch, the files and the refs alone', async () => {
    const dir = repo();
    await workspace.prepare(dir);
    await commitTask(dir, 'T1', 'src/one.js', 'x\n', 'builder:T1:1');
    const before = [refs(dir), git(dir, 'status', '--porcelain'), git(dir, 'branch', '--show-current')];
    await workspace.diffFor(dir, 'T1');
    expect([refs(dir), git(dir, 'status', '--porcelain'), git(dir, 'branch', '--show-current')]).toEqual(before);
  });

  it('runs no external diff or text conversion program', async () => {
    const dir = repo();
    await workspace.prepare(dir);
    const tools = tempDir();
    const script = put(tools, 'diff-ran.sh', '#!/bin/sh\necho ran >> "$(dirname "$0")/diff-ran.txt"\n');
    chmodSync(script, 0o755);
    git(dir, 'config', 'diff.external', script);
    git(dir, 'config', 'diff.evil.textconv', script);
    put(dir, '.gitattributes', '*.js diff=evil\n');
    await commitTask(dir, 'T1', 'src/one.js', 'x\n', 'builder:T1:1');
    const result = await workspace.diffFor(dir, 'T1');
    expect(result.patch).toContain('+x');
    expect(existsSync(join(tools, 'diff-ran.txt'))).toBe(false);
  });
});

describe('checking a target before resume (D43)', () => {
  it('allows the Builder\'s unfinished changes on relay/integration', async () => {
    const dir = repo();
    await workspace.prepare(dir);
    put(dir, 'half-done.js', 'x');
    await expect(workspace.checkResumable(dir, { builderStarted: true })).resolves.toBeUndefined();
  });

  it('refuses them on any other branch', async () => {
    const dir = repo();
    await expect(workspace.checkResumable(dir, { builderStarted: true })).rejects.toThrow(
      /switch.*relay\/integration/i,
    );
  });

  it('needs a clean repo if no Builder had started', async () => {
    const dir = repo();
    put(dir, 'mine.txt', 'x');
    await expect(workspace.checkResumable(dir, { builderStarted: false })).rejects.toThrow(
      /uncommitted changes/,
    );
  });
});
