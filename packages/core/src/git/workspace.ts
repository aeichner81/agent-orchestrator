// The only Git Relay runs itself. It never talks to a remote (AC-21) and commits only on
// relay/integration (AC-26).
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

export const INTEGRATION_BRANCH = 'relay/integration';

/** Settings in a target whose hooks or servers would run without a trust prompt (D42). */
const TARGET_SETTINGS = ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json'];

/** What a task changed on relay/integration, for the Reviewer and the Gate 2 summary. */
export interface WorkspaceDiff {
  /** For example "2 files changed, 9 insertions(+)". Empty when the task changed nothing. */
  summary: string;
  stat: string;
  patch: string;
}

/** What a real run needs from the target repo. */
export interface Workspace {
  /** Throws, having changed nothing, unless a run can start here. */
  checkStartable(dir: string): Promise<void>;
  checkResumable(dir: string, options: { builderStarted: boolean }): Promise<void>;
  /** Stops Relay's own files from showing up in the target's Git status. */
  hideRelayFolder(dir: string): Promise<void>;
  /** Switches to relay/integration, creating it from HEAD if needed. */
  prepare(dir: string): Promise<void>;
  /**
   * Commits every change. The message must contain the marker. With nothing to commit, it
   * returns an earlier commit with that marker, so a run killed just after a commit can
   * resume. Otherwise it returns null.
   */
  commitAll(dir: string, message: string, marker: string): Promise<string | null>;
  /** Everything the commits that carry this task's Relay-Task line changed (D55). */
  diffFor(dir: string, taskId: string): Promise<WorkspaceDiff>;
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

  private async branchExists(dir: string): Promise<boolean> {
    const args = ['rev-parse', '--verify', '--quiet', `refs/heads/${INTEGRATION_BRANCH}`];
    return (await this.tryGit(dir, args)).code === 0;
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

  private async checkClean(dir: string): Promise<void> {
    const output = await this.git(dir, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
    const changed = output
      .split('\0')
      .filter((entry) => entry.length > 3)
      .map((entry) => entry.slice(3))
      .filter((path) => !path.startsWith('.relay/'));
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
    const args = ['merge-base', '--is-ancestor', 'HEAD', INTEGRATION_BRANCH];
    if ((await this.tryGit(dir, args)).code !== 0) {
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

  async diffFor(dir: string, taskId: string): Promise<WorkspaceDiff> {
    // Task IDs hold only letters, digits, _ and - (D29), so the pattern is safe.
    const found = await this.git(
      dir, 'log', '--format=%H', '--extended-regexp', `--grep=^Relay-Task: ${taskId}$`, INTEGRATION_BRANCH,
    );
    const commits = found.split('\n').map((line) => line.trim()).filter(Boolean);
    const newest = commits[0];
    const oldest = commits.at(-1);
    if (!newest || !oldest) return { summary: '', stat: '', patch: '' };
    // No external diff or text conversion program may run (D39).
    const base = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', `${oldest}^`, newest];
    const [summary, stat, patch] = await Promise.all([
      this.git(dir, ...base.slice(0, 1), '--shortstat', ...base.slice(1)),
      this.git(dir, ...base.slice(0, 1), '--stat', ...base.slice(1)),
      this.git(dir, ...base),
    ]);
    return { summary: summary.trim(), stat: stat.trimEnd(), patch };
  }

  async commitAll(dir: string, message: string, marker: string): Promise<string | null> {
    const branch = await this.currentBranch(dir);
    if (branch !== INTEGRATION_BRANCH) {
      throw new Error(
        `Relay commits only on ${INTEGRATION_BRANCH}, but the target is on ${branch || 'no branch'}`,
      );
    }
    await this.git(dir, 'add', '-A');
    if ((await this.tryGit(dir, ['diff', '--cached', '--quiet'])).code === 0) {
      const earlier = await this.git(dir, 'log', '-1', '--format=%H', '--fixed-strings', `--grep=${marker}`);
      return earlier.trim() || null;
    }
    await this.git(dir, 'commit', '--no-verify', '-m', message);
    return (await this.git(dir, 'rev-parse', 'HEAD')).trim();
  }
}
