// The only Git Relay runs itself. It never talks to a remote (AC-21) and creates and changes
// only relay/* branches (AC-26).
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

export const INTEGRATION_BRANCH = 'relay/integration';
export const taskBranch = (taskId: string) => `relay/task-${taskId}`;
/** D59: inside the target, in the folder Git already ignores. */
export const worktreePath = (dir: string, taskId: string) => join(dir, '.relay', 'worktrees', taskId);

/** Settings in a target whose hooks or servers would run without a trust prompt (D42). */
const TARGET_SETTINGS = ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json'];

/** In each worktree: the run that owns it. */
const OWNER_FILE = join('.relay', 'run-id');

/** What a task changed, for the Reviewer and the Gate 2 summary. */
export interface WorkspaceDiff {
  /** For example "2 files changed, 9 insertions(+)". Empty when the task changed nothing. */
  summary: string;
  stat: string;
  patch: string;
}

export type MergeStart =
  /** Merged into the working files and staged, but not committed. */
  | { status: 'ready' }
  /** This run has already committed the merge. */
  | { status: 'already' }
  | { status: 'conflict'; files: string[] };

/** What a real run needs from the target repo. */
export interface Workspace {
  /** Throws, having changed nothing, unless a run can start here. */
  checkStartable(dir: string): Promise<void>;
  checkResumable(dir: string, options: { builderStarted: boolean }): Promise<void>;
  /** Stops Relay's own files from showing up in the target's Git status. */
  hideRelayFolder(dir: string): Promise<void>;
  /** Switches the main checkout to relay/integration, creating it from HEAD if needed. */
  prepare(dir: string): Promise<void>;
  /** Creates or reuses the task's worktree on relay/task-<id>, and returns its folder (D62). */
  openTask(dir: string, taskId: string, runId: string): Promise<string>;
  /** Removes the task's worktree. Its branch is kept. */
  closeTask(dir: string, taskId: string): Promise<void>;
  /**
   * Commits every change in a checkout that is on the given branch. The message must contain
   * the marker. With nothing to commit, it returns an earlier commit with that marker, so a
   * run killed just after a commit can resume. Otherwise it returns null.
   */
  commitAll(dir: string, message: string, marker: string, branch?: string): Promise<string | null>;
  /** The patch of one commit against its first parent, so a merge shows what it brought in (D68). */
  diffOfCommit(dir: string, sha: string): Promise<string>;
  /** The task's branch against relay/integration, or its merge commit once merged. */
  diffFor(dir: string, taskId: string): Promise<WorkspaceDiff>;
  /** Merges the task into the main checkout without committing (D63). */
  startMerge(dir: string, taskId: string, runId: string): Promise<MergeStart>;
  /** Commits the merge that startMerge began, after adding the files whose conflicts were resolved. */
  commitMerge(dir: string, message: string, resolved?: string[]): Promise<string>;
  /** Drops a merge in progress. Does nothing if there is none. */
  abortMerge(dir: string): Promise<void>;
  /** Which of these files still hold conflict markers. */
  conflictsLeft(dir: string, files: string[]): Promise<string[]>;
  /** Merges relay/integration into the task branch, leaving any conflicts for its Builder (D64). */
  updateTask(dir: string, taskId: string): Promise<{ conflicts: string[] }>;
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

// Agent-written code must not get to run through Git (D39).
const SAFE = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'commit.gpgsign=false',
];
// No external diff or text conversion program may run either.
const PLAIN_DIFF = ['--no-color', '--no-ext-diff', '--no-textconv'];

const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);

export class GitWorkspace implements Workspace {
  private tryGit(dir: string, args: string[]): Promise<GitResult> {
    return new Promise((done, fail) => {
      const options = { cwd: dir, windowsHide: true, maxBuffer: 16e6 };
      execFile('git', [...SAFE, ...args], options, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          fail(new Error(`Git could not be run: ${error.message}`, { cause: error }));
          return;
        }
        done({ code: error ? Number(error.code) : 0, stdout: String(stdout), stderr: String(stderr) });
      });
    });
  }

  private async git(dir: string, ...args: string[]): Promise<string> {
    const result = await this.tryGit(dir, args);
    if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
    return result.stdout;
  }

  private async currentBranch(dir: string): Promise<string> {
    return (await this.git(dir, 'branch', '--show-current')).trim();
  }

  private async branchExists(dir: string, branch = INTEGRATION_BRANCH): Promise<boolean> {
    const args = ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`];
    return (await this.tryGit(dir, args)).code === 0;
  }

  private async isMerging(dir: string): Promise<boolean> {
    return (await this.tryGit(dir, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).code === 0;
  }

  private async unmerged(dir: string): Promise<string[]> {
    return lines(await this.git(dir, 'diff', ...PLAIN_DIFF, '--name-only', '--diff-filter=U'));
  }

  private async mergedIntoIntegration(dir: string, branch: string): Promise<boolean> {
    return (await this.tryGit(dir, ['merge-base', '--is-ancestor', branch, INTEGRATION_BRANCH])).code === 0;
  }

  private async checkRepo(dir: string): Promise<void> {
    const top = await this.tryGit(dir, ['rev-parse', '--show-toplevel']);
    if (top.code !== 0) throw new Error(`The target is not a Git repository: ${dir}`);
    const real = (path: string) => realpathSync.native(path);
    if (relative(real(top.stdout.trim()), real(dir)) !== '') {
      throw new Error(`The target must be the top folder of its repository: ${top.stdout.trim()}`);
    }
    if ((await this.tryGit(dir, ['rev-parse', '--verify', '--quiet', 'HEAD'])).code !== 0) {
      throw new Error(`The target repository has no commit yet. Make a first commit: ${dir}`);
    }
    const found = TARGET_SETTINGS.filter((file) => existsSync(join(dir, file)));
    if (found.length > 0) {
      throw new Error(
        `The target has ${found.join(' and ')}. Their hooks and servers would run without asking, so Relay won't run here.`,
      );
    }
  }

  private async changedFiles(dir: string): Promise<string[]> {
    const output = await this.git(dir, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
    return output
      .split('\0')
      .filter((entry) => entry.length > 3)
      .map((entry) => entry.slice(3))
      .filter((path) => !path.startsWith('.relay/'));
  }

  private async checkClean(dir: string): Promise<void> {
    const changed = await this.changedFiles(dir);
    if (changed.length === 0) return;
    const shown = changed.slice(0, 10).map((path) => `  ${path}`).join('\n');
    const more = changed.length > 10 ? `\n  and ${changed.length - 10} more` : '';
    throw new Error(
      `The target has uncommitted changes. Commit or stash them first. Nothing was changed.\n${shown}${more}`,
    );
  }

  async checkStartable(dir: string): Promise<void> {
    await this.checkRepo(dir);
    await this.checkClean(dir);
    if (!(await this.branchExists(dir))) return;
    if (!(await this.mergedIntoIntegration(dir, 'HEAD'))) {
      throw new Error(
        `The branch ${INTEGRATION_BRANCH} exists but doesn't contain your current commit. Merge or delete it first.`,
      );
    }
  }

  async checkResumable(dir: string, options: { builderStarted: boolean }): Promise<void> {
    if (!options.builderStarted) return this.checkStartable(dir);
    await this.checkRepo(dir);
    if ((await this.currentBranch(dir)) !== INTEGRATION_BRANCH) {
      throw new Error(`Switch the target to ${INTEGRATION_BRANCH} before resuming.`);
    }
  }

  async hideRelayFolder(dir: string): Promise<void> {
    const path = (await this.git(dir, 'rev-parse', '--git-path', 'info/exclude')).trim();
    const file = resolve(dir, path);
    const text = await readFile(file, 'utf8').catch(() => '');
    if (text.split(/\r?\n/).includes('.relay/')) return;
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}.relay/\n`);
  }

  async prepare(dir: string): Promise<void> {
    await this.hideRelayFolder(dir);
    if ((await this.currentBranch(dir)) === INTEGRATION_BRANCH) return;
    const create = (await this.branchExists(dir)) ? [] : ['-c'];
    await this.git(dir, 'switch', ...create, INTEGRATION_BRANCH);
  }

  private async isWorktree(dir: string, path: string): Promise<boolean> {
    if (!existsSync(path)) return false;
    const listed = lines(await this.git(dir, 'worktree', 'list', '--porcelain'))
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length));
    const real = realpathSync.native(path);
    return listed.some((entry) => existsSync(entry) && relative(realpathSync.native(entry), real) === '');
  }

  async openTask(dir: string, taskId: string, runId: string): Promise<string> {
    const path = worktreePath(dir, taskId);
    const branch = taskBranch(taskId);
    // Forgets worktrees whose folders are gone, so that they can be created again.
    await this.git(dir, 'worktree', 'prune');
    const stale = new Error(
      `The branch ${branch} holds work from an earlier run that isn't in ${INTEGRATION_BRANCH}. Merge or delete it first.`,
    );

    if (await this.isWorktree(dir, path)) {
      const owner = (await readFile(join(path, OWNER_FILE), 'utf8').catch(() => '')).trim();
      if (owner === runId) return path;
      const dirty = (await this.changedFiles(path)).length > 0;
      if (dirty || !(await this.mergedIntoIntegration(dir, branch))) throw stale;
      await this.git(dir, 'worktree', 'remove', '--force', path);
    } else if (existsSync(path)) {
      throw new Error(`${path} exists but is not a Relay worktree. Move it away first.`);
    }

    if (!(await this.branchExists(dir, branch))) {
      await this.git(dir, 'worktree', 'add', '-b', branch, path, INTEGRATION_BRANCH);
    } else {
      // This run's own commits are kept. An earlier run's branch is reused only if nothing is lost.
      const own = await this.git(dir, 'log', '-1', '--format=%H', '--fixed-strings', `--grep=Relay-Call: ${runId} `, branch);
      if (!own.trim()) {
        if (!(await this.mergedIntoIntegration(dir, branch))) throw stale;
        await this.git(dir, 'branch', '-f', branch, INTEGRATION_BRANCH);
      }
      await this.git(dir, 'worktree', 'add', path, branch);
    }
    await mkdir(dirname(join(path, OWNER_FILE)), { recursive: true });
    await writeFile(join(path, OWNER_FILE), `${runId}\n`);
    return path;
  }

  async closeTask(dir: string, taskId: string): Promise<void> {
    const path = worktreePath(dir, taskId);
    // --force: the work is committed, and what is left are Relay's own copies and build output.
    if (await this.isWorktree(dir, path)) await this.git(dir, 'worktree', 'remove', '--force', path);
  }

  async commitAll(
    dir: string,
    message: string,
    marker: string,
    expected: string = INTEGRATION_BRANCH,
  ): Promise<string | null> {
    const branch = await this.currentBranch(dir);
    if (branch !== expected) {
      throw new Error(`Relay commits only on ${expected} here, but this checkout is on ${branch || 'no branch'}`);
    }
    await this.git(dir, 'add', '-A');
    const merging = await this.isMerging(dir);
    if (!merging && (await this.tryGit(dir, ['diff', '--cached', '--quiet'])).code === 0) {
      const earlier = await this.git(dir, 'log', '-1', '--format=%H', '--fixed-strings', `--grep=${marker}`);
      return earlier.trim() || null;
    }
    await this.git(dir, 'commit', '--no-verify', '-m', message);
    return (await this.git(dir, 'rev-parse', 'HEAD')).trim();
  }

  async diffOfCommit(dir: string, sha: string): Promise<string> {
    return this.git(dir, 'diff', ...PLAIN_DIFF, `${sha}^1`, sha);
  }

  async diffFor(dir: string, taskId: string): Promise<WorkspaceDiff> {
    // Task IDs hold only letters, digits, _ and - (D29), so the pattern is safe.
    const merged = await this.git(
      dir, 'log', '-1', '--merges', '--format=%H', '--extended-regexp', `--grep=^Relay-Task: ${taskId}$`,
      INTEGRATION_BRANCH,
    );
    let range: string[];
    if (merged.trim()) range = [`${merged.trim()}^1`, merged.trim()];
    else if (await this.branchExists(dir, taskBranch(taskId))) {
      range = [`${INTEGRATION_BRANCH}...${taskBranch(taskId)}`];
    } else return { summary: '', stat: '', patch: '' };
    const [summary, stat, patch] = await Promise.all([
      this.git(dir, 'diff', ...PLAIN_DIFF, '--shortstat', ...range),
      this.git(dir, 'diff', ...PLAIN_DIFF, '--stat', ...range),
      this.git(dir, 'diff', ...PLAIN_DIFF, ...range),
    ]);
    return { summary: summary.trim(), stat: stat.trimEnd(), patch };
  }

  async startMerge(dir: string, taskId: string, runId: string): Promise<MergeStart> {
    const branch = await this.currentBranch(dir);
    if (branch !== INTEGRATION_BRANCH) {
      throw new Error(`Relay merges only into ${INTEGRATION_BRANCH}, but the target is on ${branch || 'no branch'}`);
    }
    // A merge left over from a run that was killed is started again.
    await this.abortMerge(dir);
    const done = await this.git(
      dir, 'log', '-1', '--format=%H', '--extended-regexp', `--grep=^Relay-Merge: ${runId} ${taskId}$`,
    );
    if (done.trim()) return { status: 'already' };
    const result = await this.tryGit(dir, ['merge', '--no-ff', '--no-commit', taskBranch(taskId)]);
    if (result.code === 0) {
      // "Already up to date" leaves no merge to commit.
      return (await this.isMerging(dir)) ? { status: 'ready' } : { status: 'already' };
    }
    const files = await this.unmerged(dir);
    if (files.length > 0) return { status: 'conflict', files };
    await this.abortMerge(dir);
    throw new Error(`git merge failed: ${(result.stderr || result.stdout).trim()}`);
  }

  async commitMerge(dir: string, message: string, resolved: string[] = []): Promise<string> {
    if (resolved.length > 0) {
      const left = await this.conflictsLeft(dir, resolved);
      if (left.length > 0) throw new Error(`Conflict markers are still in ${left.join(', ')}`);
      await this.git(dir, 'add', '-A', '--', ...resolved);
    }
    const open = await this.unmerged(dir);
    if (open.length > 0) throw new Error(`These files are still in conflict, with markers or not: ${open.join(', ')}`);
    // Only what is staged: files that the checks left behind stay out.
    await this.git(dir, 'commit', '--no-verify', '-m', message);
    return (await this.git(dir, 'rev-parse', 'HEAD')).trim();
  }

  async abortMerge(dir: string): Promise<void> {
    if (await this.isMerging(dir)) await this.git(dir, 'merge', '--abort');
  }

  async conflictsLeft(dir: string, files: string[]): Promise<string[]> {
    const left: string[] = [];
    for (const file of files) {
      // A file deleted to resolve the conflict has no markers.
      const text = await readFile(join(dir, file), 'utf8').catch(() => '');
      if (/^(<{7}|>{7})( |$)/m.test(text)) left.push(file);
    }
    return left;
  }

  async updateTask(dir: string, taskId: string): Promise<{ conflicts: string[] }> {
    const path = worktreePath(dir, taskId);
    const branch = await this.currentBranch(path);
    if (branch !== taskBranch(taskId)) {
      throw new Error(`The worktree of ${taskId} is on ${branch || 'no branch'}, not ${taskBranch(taskId)}`);
    }
    // A resumed run may find the update already half done.
    if (await this.isMerging(path)) return { conflicts: await this.unmerged(path) };
    const message = `Update ${taskBranch(taskId)} from ${INTEGRATION_BRANCH}`;
    const result = await this.tryGit(path, ['merge', '--no-ff', '-m', message, INTEGRATION_BRANCH]);
    if (result.code === 0) return { conflicts: [] };
    const conflicts = await this.unmerged(path);
    if (conflicts.length > 0) return { conflicts };
    throw new Error(`git merge failed: ${(result.stderr || result.stdout).trim()}`);
  }
}
