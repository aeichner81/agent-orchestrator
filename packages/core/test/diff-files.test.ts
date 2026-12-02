// AC-38, D68: each block's diff is saved as a patch file in the run folder.
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { startRun, type Workspace } from '../src/index.js';
import { harness, testFails, type HarnessOptions } from './support/harness.js';
import { task } from './support/graphs.js';
import { removeTempDirs } from './support/tmp.js';
import { DIFF, fakeWorkspace, passingChecks } from './support/workspace.js';

afterAll(removeTempDirs);

async function run(options: HarnessOptions = { tasks: [task('T1')] }, overrides: Partial<Workspace> = {}) {
  const setup = await harness(options);
  const fake = fakeWorkspace({ diffOfCommit: async (_dir, sha) => `patch of ${sha}\n`, ...overrides });
  setup.deps.workspace = fake.workspace;
  setup.deps.checks = passingChecks();
  const result = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
  const diff = (name: string) => setup.store.readText(join(result.runDir, 'diffs', `${name}.patch`));
  const names = () =>
    [...setup.store.files.keys()].filter((k) => k.endsWith('.patch')).map((k) => k.split('/').pop()!).sort();
  return { ...setup, ...fake, result, diff, names };
}

describe('saved diffs', () => {
  it('has one for the Builder, the Tester, the Reviewer and the merge', async () => {
    const { diff, names } = await run();
    expect(names()).toEqual([
      'builder-T1-1.patch', 'integrator-T1-1.patch', 'reviewer-T1-1.patch', 'tester-T1-1.patch',
    ]);
    expect(await diff('builder-T1-1')).toBe('patch of 0000001abcdef\n');
    expect(await diff('tester-T1-1')).toBe('patch of 0000002abcdef\n');
    expect(await diff('reviewer-T1-1')).toBe(DIFF.patch);
    expect(await diff('integrator-T1-1')).toBe('patch of mmmmmm1abcdef\n');
  });

  it('keeps one for each attempt', async () => {
    const { names } = await run({ tasks: [task('T1')], overrides: { 'tester:T1:1': testFails('boom') } });
    expect(names()).toContain('builder-T1-2.patch');
    expect(names()).toContain('tester-T1-2.patch');
  });

  it('has none for a Tester that committed nothing', async () => {
    const { names } = await run(undefined, {
      commitAll: async (_dir, _message, marker) => (marker.includes('tester') ? null : 'abcdef1234567'),
    });
    expect(names()).not.toContain('tester-T1-1.patch');
  });

  it('cuts a very large patch and says so', async () => {
    const { diff } = await run(undefined, { diffOfCommit: async () => `${'x'.repeat(250_000)}END` });
    const text = (await diff('builder-T1-1'))!;
    expect(text.length).toBeLessThan(200_200);
    expect(text).toMatch(/cut short/);
    expect(text).not.toContain('END');
  });

  it('carries on if a diff cannot be read', async () => {
    const { result, names } = await run(undefined, {
      diffOfCommit: async () => {
        throw new Error('git failed');
      },
    });
    expect(result.outcome).toBe('completed');
    expect(names()).toEqual(['reviewer-T1-1.patch']);
  });

  it('has none in a demo run, which uses no Git', async () => {
    const setup = await harness({ tasks: [task('T1')] });
    await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
    expect([...setup.store.files.keys()].filter((k) => k.endsWith('.patch'))).toEqual([]);
  });
});
