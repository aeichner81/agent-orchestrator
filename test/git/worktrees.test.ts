// AC-16, AC-19, AC-26, D59, D62-D67: task worktrees and merging, on real local Git.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { GitWorkspace, INTEGRATION_BRANCH } from '../../packages/core/src/git/workspace.js';
import { put, removeTempDirs, tempDir } from '../../packages/core/test/support/tmp.js';

afterAll(removeTempDirs);

const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir }).toString().trim();
const workspace = new GitWorkspace();

async function repo(): Promise<string> {
  const dir = tempDir();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'core.autocrlf', 'false');
  put(dir, 'shared.txt', 'one\ntwo\nthree\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  await workspace.prepare(dir);
  return dir;
}

const refs = (dir: string) => git(dir, 'for-each-ref', '--format=%(refname) %(objectname)');
const outsideRelay = (dir: string) =>
  refs(dir).split('\n').filter((line) => !line.startsWith('refs/heads/relay/')).join('\n');
const read = (...parts: string[]) => readFileSync(join(...parts), 'utf8');
const status = (dir: string) => git(dir, 'status', '--porcelain');

async function build(dir: string, taskId: string, file: string, content: string, run = 'run-1') {
  const tree = await workspace.openTask(dir, taskId, run);
  put(tree, file, content);
  const marker = `Relay-Call: ${run} builder:${taskId}:1`;
  await workspace.commitAll(tree, `${taskId}: work\n\nRelay-Task: ${taskId}\n${marker}`, marker, `relay/task-${taskId}`);
  return tree;
}

const mergeMessage = (taskId: string, run = 'run-1') => `Merge ${taskId}\n\nRelay-Task: ${taskId}\nRelay-Merge: ${run} ${taskId}`;

async function merge(dir: string, taskId: string, run = 'run-1') {
  expect(await workspace.startMerge(dir, taskId, run)).toEqual({ status: 'ready' });
  return workspace.commitMerge(dir, mergeMessage(taskId, run));
}

describe('a task worktree (AC-16)', () => {
  it('is its own folder and branch, taken from relay/integration', async () => {
    const dir = await repo();
    const before = outsideRelay(dir);
    const tree = await workspace.openTask(dir, 'T1', 'run-1');
    expect(tree).toBe(join(dir, '.relay', 'worktrees', 'T1'));
    expect(git(tree, 'branch', '--show-current')).toBe('relay/task-T1');
    expect(git(tree, 'rev-parse', 'HEAD')).toBe(git(dir, 'rev-parse', INTEGRATION_BRANCH));
    expect(read(tree, 'shared.txt')).toContain('one');
    expect(git(dir, 'branch', '--show-current')).toBe(INTEGRATION_BRANCH);
    expect(status(dir)).toBe('');
    expect(outsideRelay(dir)).toBe(before);
  });

  it('keeps tasks apart', async () => {
    const dir = await repo();
    const one = await build(dir, 'T1', 'one.txt', '1\n');
    const two = await workspace.openTask(dir, 'T2', 'run-1');
    expect(existsSync(join(two, 'one.txt'))).toBe(false);
    expect(existsSync(join(dir, 'one.txt'))).toBe(false);
    expect(git(one, 'branch', '--show-current')).toBe('relay/task-T1');
  });

  it('is reused by the same run, with unfinished changes (D67)', async () => {
    const dir = await repo();
    const tree = await workspace.openTask(dir, 'T1', 'run-1');
    put(tree, 'half-done.txt', 'x\n');
    expect(await workspace.openTask(dir, 'T1', 'run-1')).toBe(tree);
    expect(existsSync(join(tree, 'half-done.txt'))).toBe(true);
  });

  it('commits on the task branch only', async () => {
    const dir = await repo();
    const integration = git(dir, 'rev-parse', INTEGRATION_BRANCH);
    const tree = await build(dir, 'T1', 'one.txt', '1\n');
    expect(git(dir, 'rev-parse', INTEGRATION_BRANCH)).toBe(integration);
    expect(git(tree, 'log', '-1', '--format=%s')).toBe('T1: work');
    expect(status(tree)).toBe('');
    put(tree, 'more.txt', 'x\n');
    await expect(workspace.commitAll(tree, 'no', 'no', 'relay/task-T2')).rejects.toThrow(/relay\/task-T2/);
    await expect(workspace.commitAll(tree, 'no', 'no')).rejects.toThrow(/relay\/integration/);
  });

  it('can be removed once done, and comes back with its commits if needed', async () => {
    const dir = await repo();
    const tree = await build(dir, 'T1', 'one.txt', '1\n');
    put(tree, '.relay/spec.md', 'copy\n');
    await workspace.closeTask(dir, 'T1');
    expect(existsSync(tree)).toBe(false);
    expect(git(dir, 'rev-parse', '--verify', 'refs/heads/relay/task-T1')).not.toBe('');
    await workspace.openTask(dir, 'T1', 'run-1');
    expect(existsSync(join(tree, 'one.txt'))).toBe(true);
    await expect(workspace.closeTask(dir, 'T9')).resolves.toBeUndefined();
  });

  it('comes back if its folder was deleted by hand', async () => {
    const dir = await repo();
    const tree = await build(dir, 'T1', 'one.txt', '1\n');
    rmSync(tree, { recursive: true, force: true });
    expect(await workspace.openTask(dir, 'T1', 'run-1')).toBe(tree);
    expect(existsSync(join(tree, 'one.txt'))).toBe(true);
  });

  it('starts fresh when an earlier run\'s branch was merged', async () => {
    const dir = await repo();
    await build(dir, 'T1', 'one.txt', '1\n');
    await merge(dir, 'T1');
    await workspace.closeTask(dir, 'T1');
    put(dir, 'later.txt', 'x\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'later work');
    const tree = await workspace.openTask(dir, 'T1', 'run-2');
    expect(git(tree, 'rev-parse', 'HEAD')).toBe(git(dir, 'rev-parse', INTEGRATION_BRANCH));
    expect(existsSync(join(tree, 'later.txt'))).toBe(true);
  });

  it('refuses to reuse an earlier run\'s unmerged work, and changes nothing', async () => {
    const dir = await repo();
    const tree = await build(dir, 'T1', 'one.txt', '1\n');
    const before = refs(dir);
    await expect(workspace.openTask(dir, 'T1', 'run-2')).rejects.toThrow(/relay\/task-T1.*merge or delete/is);
    await workspace.closeTask(dir, 'T1');
    await expect(workspace.openTask(dir, 'T1', 'run-2')).rejects.toThrow(/relay\/task-T1/);
    expect(refs(dir)).toBe(before);
    expect(existsSync(tree)).toBe(false);
  });

  it('never deletes a folder that is not its worktree', async () => {
    const dir = await repo();
    const folder = join(dir, '.relay', 'worktrees', 'T1');
    put(folder, 'notes.txt', 'mine\n');
    await expect(workspace.openTask(dir, 'T1', 'run-1')).rejects.toThrow(/not a Relay worktree/);
    expect(read(folder, 'notes.txt')).toBe('mine\n');
  });
});

describe('what a task changed', () => {
  it('is its branch against relay/integration, even after integration moved on', async () => {
    const dir = await repo();
    await build(dir, 'T1', 'one.txt', '1\n');
    await build(dir, 'T2', 'two.txt', '2\n');
    await merge(dir, 'T2');
    const one = await workspace.diffFor(dir, 'T1');
    expect(one.summary).toMatch(/1 file changed/);
    expect(one.patch).toContain('one.txt');
    expect(one.patch).not.toContain('two.txt');
  });

  it('is the merge commit once merged', async () => {
    const dir = await repo();
    await build(dir, 'T1', 'one.txt', '1\n');
    await build(dir, 'T2', 'two.txt', '2\n');
    await merge(dir, 'T1');
    await merge(dir, 'T2');
    const one = await workspace.diffFor(dir, 'T1');
    expect(one.patch).toContain('one.txt');
    expect(one.patch).not.toContain('two.txt');
  });

  it('leaves the branch, the files and the refs alone', async () => {
    const dir = await repo();
    await build(dir, 'T1', 'one.txt', '1\n');
    const before = [refs(dir), status(dir), git(dir, 'branch', '--show-current')];
    await workspace.diffFor(dir, 'T1');
    expect([refs(dir), status(dir), git(dir, 'branch', '--show-current')]).toEqual(before);
  });

  it('runs no external diff or text conversion program (D39)', async () => {
    const dir = await repo();
    const tools = tempDir();
    const script = put(tools, 'diff-ran.sh', '#!/bin/sh\necho ran >> "$(dirname "$0")/diff-ran.txt"\n');
    chmodSync(script, 0o755);
    git(dir, 'config', 'diff.external', script);
    git(dir, 'config', 'diff.evil.textconv', script);
    const tree = await workspace.openTask(dir, 'T1', 'run-1');
    put(tree, '.gitattributes', '*.js diff=evil\n');
    put(tree, 'one.js', 'x\n');
    await workspace.commitAll(tree, 'm Relay-Call: run-1 a', 'Relay-Call: run-1 a', 'relay/task-T1');
    expect((await workspace.diffFor(dir, 'T1')).patch).toContain('+x');
    expect(existsSync(join(tools, 'diff-ran.txt'))).toBe(false);
  });

  it('is empty for a task that never started', async () => {
    expect(await workspace.diffFor(await repo(), 'T9')).toEqual({ summary: '', stat: '', patch: '' });
  });
});

describe('the patch of a commit (AC-38, D68)', () => {
  it('shows one commit, and for a merge what it brought in', async () => {
    const dir = await repo();
    const tree = await build(dir, 'T1', 'one.txt', '1\n');
    const first = git(tree, 'rev-parse', 'HEAD');
    put(tree, 'two.txt', '2\n');
    await workspace.commitAll(tree, 'more m2', 'm2', 'relay/task-T1');
    expect(await workspace.diffOfCommit(tree, first)).toContain('one.txt');
    expect(await workspace.diffOfCommit(tree, first)).not.toContain('two.txt');
    const merged = await merge(dir, 'T1');
    const patch = await workspace.diffOfCommit(dir, merged);
    expect(patch).toContain('+1');
    expect(patch).toContain('+2');
  });
});

describe('merging a task (AC-19, D63)', () => {
  it('stages the result without committing, then commits it', async () => {
    const dir = await repo();
    const before = outsideRelay(dir);
    await build(dir, 'T1', 'one.txt', '1\n');
    const integration = git(dir, 'rev-parse', INTEGRATION_BRANCH);
    expect(await workspace.startMerge(dir, 'T1', 'run-1')).toEqual({ status: 'ready' });
    expect(git(dir, 'rev-parse', INTEGRATION_BRANCH)).toBe(integration);
    expect(read(dir, 'one.txt')).toBe('1\n');
    // Files the checks leave behind stay out of the merge commit.
    put(dir, 'coverage.out', 'x\n');
    const sha = await workspace.commitMerge(dir, mergeMessage('T1'));
    expect(sha).toBe(git(dir, 'rev-parse', INTEGRATION_BRANCH));
    expect(git(dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
    expect(git(dir, 'show', '--name-only', '--format=', '--first-parent', 'HEAD')).toBe('one.txt');
    expect(outsideRelay(dir)).toBe(before);
  });

  it('can be abandoned, leaving integration as it was', async () => {
    const dir = await repo();
    await build(dir, 'T1', 'one.txt', '1\n');
    const integration = git(dir, 'rev-parse', INTEGRATION_BRANCH);
    await workspace.startMerge(dir, 'T1', 'run-1');
    await workspace.abortMerge(dir);
    expect(git(dir, 'rev-parse', INTEGRATION_BRANCH)).toBe(integration);
    expect(existsSync(join(dir, 'one.txt'))).toBe(false);
    expect(status(dir)).toBe('');
    await expect(workspace.abortMerge(dir)).resolves.toBeUndefined();
  });

  it('starts over if a merge was left half done (D67)', async () => {
    const dir = await repo();
    await build(dir, 'T1', 'one.txt', '1\n');
    await workspace.startMerge(dir, 'T1', 'run-1');
    expect(await workspace.startMerge(dir, 'T1', 'run-1')).toEqual({ status: 'ready' });
  });

  it('knows a task this run already merged (D67)', async () => {
    const dir = await repo();
    await build(dir, 'T1', 'one.txt', '1\n');
    await merge(dir, 'T1');
    expect(await workspace.startMerge(dir, 'T1', 'run-1')).toEqual({ status: 'already' });
  });

  it('reports the files in conflict', async () => {
    const dir = await repo();
    await build(dir, 'T1', 'shared.txt', 'one\nfrom T1\nthree\n');
    await build(dir, 'T2', 'shared.txt', 'one\nfrom T2\nthree\n');
    await merge(dir, 'T1');
    expect(await workspace.startMerge(dir, 'T2', 'run-1')).toEqual({ status: 'conflict', files: ['shared.txt'] });
    expect(await workspace.conflictsLeft(dir, ['shared.txt'])).toEqual(['shared.txt']);
    put(dir, 'shared.txt', 'one\nfrom both\nthree\n');
    expect(await workspace.conflictsLeft(dir, ['shared.txt'])).toEqual([]);
    await workspace.commitMerge(dir, mergeMessage('T2'), ['shared.txt']);
    expect(read(dir, 'shared.txt')).toBe('one\nfrom both\nthree\n');
    expect(status(dir)).toBe('');
  });

  it('refuses to commit a merge that still has markers', async () => {
    const dir = await repo();
    await build(dir, 'T1', 'shared.txt', 'one\nfrom T1\nthree\n');
    await build(dir, 'T2', 'shared.txt', 'one\nfrom T2\nthree\n');
    await merge(dir, 'T1');
    await workspace.startMerge(dir, 'T2', 'run-1');
    await expect(workspace.commitMerge(dir, mergeMessage('T2'), ['shared.txt'])).rejects.toThrow(/markers/);
    await workspace.abortMerge(dir);
    expect(status(dir)).toBe('');
  });
});

describe('bringing a task up to date before its Builder tries again (D64)', () => {
  it('merges relay/integration into the task branch', async () => {
    const dir = await repo();
    const one = await build(dir, 'T1', 'one.txt', '1\n');
    await build(dir, 'T2', 'two.txt', '2\n');
    await merge(dir, 'T2');
    expect(await workspace.updateTask(dir, 'T1')).toEqual({ conflicts: [] });
    expect(existsSync(join(one, 'two.txt'))).toBe(true);
    expect(status(one)).toBe('');
    expect(await workspace.updateTask(dir, 'T1')).toEqual({ conflicts: [] });
  });

  it('leaves conflict markers for the Builder to resolve', async () => {
    const dir = await repo();
    const two = await build(dir, 'T2', 'shared.txt', 'one\nfrom T2\nthree\n');
    await build(dir, 'T1', 'shared.txt', 'one\nfrom T1\nthree\n');
    await merge(dir, 'T1');
    expect(await workspace.updateTask(dir, 'T2')).toEqual({ conflicts: ['shared.txt'] });
    expect(read(two, 'shared.txt')).toContain('<<<<<<<');
    // Asking again, as a resumed run does, reports the same.
    expect(await workspace.updateTask(dir, 'T2')).toEqual({ conflicts: ['shared.txt'] });
    put(two, 'shared.txt', 'one\nfrom both\nthree\n');
    const marker = 'Relay-Call: run-1 builder:T2:2';
    await workspace.commitAll(two, `T2: resolve\n\n${marker}`, marker, 'relay/task-T2');
    expect(await workspace.startMerge(dir, 'T2', 'run-1')).toEqual({ status: 'ready' });
  });
});
