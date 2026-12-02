// A stand-in for Git and for the project's build and test commands. Nothing here starts a process.
import { join } from 'node:path';
import type { ProjectChecks, Workspace, WorkspaceDiff } from '../../src/index.js';

export const DIFF: WorkspaceDiff = {
  summary: '2 files changed, 9 insertions(+)',
  stat: ' src/tip.js | 5 +++++\n test/tip.test.js | 4 ++++',
  patch: 'diff --git a/src/tip.js b/src/tip.js\n+export const tip = 1;\n',
};

export const treeOf = (dir: string, taskId: string) => join(dir, '.relay', 'worktrees', taskId);

/** `calls` records "method" or "method:taskId" in order. */
export function fakeWorkspace(overrides: Partial<Workspace> = {}) {
  const calls: string[] = [];
  const commits: Array<{ message: string; marker: string; dir: string; branch: string | undefined }> = [];
  const merges: Array<{ message: string; resolved: string[] }> = [];
  const defaults: Workspace = {
    checkStartable: async () => {},
    checkResumable: async (_dir, options) => {
      calls.push(`builderStarted=${options.builderStarted}`);
    },
    hideRelayFolder: async () => {},
    prepare: async () => {},
    openTask: async (dir, taskId) => treeOf(dir, taskId),
    closeTask: async () => {},
    commitAll: async (dir, message, marker, branch) => {
      commits.push({ message, marker, dir, branch });
      return `${String(commits.length).padStart(7, '0')}abcdef`;
    },
    diffFor: async () => DIFF,
    diffOfCommit: async () => DIFF.patch,
    startMerge: async () => ({ status: 'ready' }),
    commitMerge: async (_dir, message, resolved) => {
      merges.push({ message, resolved: resolved ?? [] });
      return `${String(merges.length).padStart(7, 'm')}abcdef`;
    },
    abortMerge: async () => {},
    conflictsLeft: async () => [],
    updateTask: async () => ({ conflicts: [] }),
  };
  const methods = Object.assign(defaults, overrides);
  const PER_TASK = new Set(['openTask', 'closeTask', 'diffFor', 'startMerge', 'updateTask']);
  const workspace = Object.fromEntries(
    Object.entries(methods).map(([name, method]) => [
      name,
      (...args: unknown[]) => {
        calls.push(PER_TASK.has(name) ? `${name}:${String(args[1])}` : name);
        return (method as (...a: unknown[]) => unknown)(...args);
      },
    ]),
  ) as unknown as Workspace;
  return { workspace, calls, commits, merges };
}

export const passingChecks = (log: string[] = []): ProjectChecks => ({
  run: async (dir) => {
    log.push(`checks:${dir}`);
    return { ok: true, output: 'all good' };
  },
});
