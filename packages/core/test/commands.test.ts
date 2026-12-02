// AC-19, D63: the checks Relay runs on a merge. The process is faked, so nothing is started (AC-9).
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, NodeProjectChecks } from '../src/index.js';
import { fakeSpawner, type Reply, type Spawned } from './support/fake-process.js';
import { put, removeTempDirs, tempDir } from './support/tmp.js';

afterAll(removeTempDirs);

const project = (scripts: Record<string, string> = { test: 'node --test', build: 'tsc' }) => {
  const dir = tempDir();
  put(dir, 'package.json', JSON.stringify({ scripts }));
  return dir;
};

const commandOf = (p: Spawned) => p.args.at(-1);

function checksFor(reply: (p: Spawned) => Reply = () => ({}), options: { timeoutMs?: number; platform?: NodeJS.Platform } = {}) {
  const fake = fakeSpawner(reply);
  const checks = new NodeProjectChecks({
    spawn: fake.spawn,
    env: { PATH: '/bin', ANTHROPIC_API_KEY: 'secret', CLAUDE_CODE_SIMPLE: '1' },
    ...options,
  });
  return { ...fake, checks };
}

describe('the checks on a merge', () => {
  it('runs the build, then the tests, in the given folder', async () => {
    const dir = project();
    const { checks, processes } = checksFor();
    const result = await checks.run(dir, DEFAULT_CONFIG.commands);
    expect(result.ok).toBe(true);
    expect(processes.map(commandOf)).toEqual(['npm run build', 'npm test']);
    expect(processes.every((p) => p.cwd === dir)).toBe(true);
  });

  it.each([
    ['win32', 'cmd.exe', ['/d', '/s', '/c']],
    ['linux', 'sh', ['-c']],
  ] as const)('uses the system shell on %s, because npm needs one', async (platform, shell, flags) => {
    const { checks, processes } = checksFor(() => ({}), { platform });
    await checks.run(project(), DEFAULT_CONFIG.commands);
    expect(processes[0]!.command).toBe(shell);
    expect(processes[0]!.args.slice(0, -1)).toEqual(flags);
  });

  it('removes API keys and Claude settings from the environment', async () => {
    const { checks, processes } = checksFor();
    await checks.run(project(), DEFAULT_CONFIG.commands);
    expect(processes[0]!.env).toEqual({ PATH: '/bin' });
  });

  it('stops at the first failure and gives the end of its output', async () => {
    const { checks, processes } = checksFor((p) =>
      commandOf(p) === 'npm run build' ? { stdout: `${'noise\n'.repeat(2000)}BUILD BROKE`, stderr: 'on stderr', exitCode: 2 } : {});
    const result = await checks.run(project(), DEFAULT_CONFIG.commands);
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/npm run build failed \(exit code 2\)/);
    expect(result.output).toContain('BUILD BROKE');
    expect(result.output).toContain('on stderr');
    expect(result.output.length).toBeLessThan(5000);
    expect(processes).toHaveLength(1);
  });

  it('fails when the tests fail', async () => {
    const { checks } = checksFor((p) => (commandOf(p) === 'npm test' ? { stdout: 'not ok 1', exitCode: 1 } : {}));
    const result = await checks.run(project(), DEFAULT_CONFIG.commands);
    expect(result).toMatchObject({ ok: false });
    expect(result.output).toMatch(/npm test failed/);
  });

  it('skips the default build command if the project has no build script, and says so', async () => {
    const { checks, processes } = checksFor();
    const result = await checks.run(project({ test: 'node --test' }), DEFAULT_CONFIG.commands);
    expect(processes.map(commandOf)).toEqual(['npm test']);
    expect(result.output).toMatch(/no build script/);
  });

  it('runs a build command the operator chose, whatever package.json says', async () => {
    const { checks, processes } = checksFor();
    await checks.run(project({}), { test: 'node --test', lint: '', build: 'make all' });
    expect(processes.map(commandOf)).toEqual(['make all', 'node --test']);
  });

  it('skips an empty command', async () => {
    const { checks, processes } = checksFor();
    await checks.run(project(), { test: 'npm test', lint: '', build: '' });
    expect(processes.map(commandOf)).toEqual(['npm test']);
  });

  it('does not pass a run with nothing to check', async () => {
    const { checks } = checksFor();
    const result = await checks.run(project(), { test: '', lint: '', build: '' });
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/no test command/i);
  });

  it('stops a command that takes too long', async () => {
    const { checks, processes } = checksFor(() => ({ hang: true }), { timeoutMs: 20 });
    const result = await checks.run(project(), DEFAULT_CONFIG.commands);
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/took longer than/);
    expect(processes[0]!.killed).toBe(true);
  });

  it('stops the command when the run stops', async () => {
    const stop = new AbortController();
    const { checks, processes } = checksFor(() => ({ hang: true }));
    const running = checks.run(project(), DEFAULT_CONFIG.commands, stop.signal);
    setTimeout(() => stop.abort(), 50);
    await expect(running).rejects.toThrow();
    expect(processes[0]!.killed).toBe(true);
  });
});
