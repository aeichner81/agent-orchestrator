// AC-5, AC-22, AC-23, D65: what the Integrator agent may do, in the guard and on the command line.
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkToolCall, type GuardContext } from '../src/guard/check.js';
import { encodeGuardConfig, runHook } from '../src/guard/hook.js';
import {
  ClaudeCodeRunner, DEFAULT_CONFIG, loadAgents,
  type AgentCall, type RunnerEvent,
} from '../src/index.js';
import { fakeSpawner, type Reply } from './support/fake-process.js';
import { removeTempDirs, REPO_ROOT, tempDir } from './support/tmp.js';

afterAll(removeTempDirs);

const EDITABLE = ['src/tip.js', 'docs/a b.md'];

describe.each([
  { name: 'Windows', root: 'D:\\Work Space\\target repo', sep: '\\' },
  { name: 'POSIX', root: '/home/op/work space/target repo', sep: '/' },
])('the Integrator on $name paths', ({ root, sep }) => {
  const context: GuardContext = {
    role: 'integrator', root, protectedPaths: [], testPaths: [], testCommand: 'npm test',
    editable: EDITABLE, realpath: (path) => path,
  };
  const as = (tool: string, input: unknown, extra: Partial<GuardContext> = {}) =>
    checkToolCall(tool, input, { ...context, ...extra });
  const at = (...parts: string[]) => [root, ...parts].join(sep);

  it('may edit the conflicted files', () => {
    expect(as('Edit', { file_path: at('src', 'tip.js') }).allow).toBe(true);
    expect(as('Edit', { file_path: 'src/tip.js' }).allow).toBe(true);
    expect(as('Edit', { file_path: at('docs', 'a b.md') }).allow).toBe(true);
  });

  it('may edit nothing else', () => {
    for (const file of [at('src', 'other.js'), at('src', 'tip.js.bak'), at('package.json'), at('..', 'src', 'tip.js')]) {
      expect(as('Edit', { file_path: file }).allow, file).toBe(false);
    }
    expect(as('Edit', { file_path: at('src', 'tip.js') }, { editable: [] }).allow).toBe(false);
  });

  it('may not write a protected file even if it is in conflict', () => {
    expect(as('Edit', { file_path: at('SPEC.md') }, { editable: ['SPEC.md'] }).allow).toBe(false);
    expect(as('Edit', { file_path: at('.env') }, { editable: ['.env'] }).allow).toBe(false);
  });

  it('may not create files or run commands', () => {
    expect(as('Write', { file_path: at('src', 'tip.js') })).toMatchObject({ allow: false, reason: expect.stringMatching(/integrator/i) });
    expect(as('Bash', { command: 'npm test' }).allow).toBe(false);
    expect(as('Bash', { command: 'git merge --abort' }).allow).toBe(false);
  });

  it('may read', () => {
    expect(as('Read', { file_path: at('src', 'other.js') }).allow).toBe(true);
    expect(as('Grep', { pattern: '<<<<<<<' }).allow).toBe(true);
  });
});

describe('the Integrator in the hook', () => {
  const ROOT = '/home/op/repo';
  const config = encodeGuardConfig({
    role: 'integrator', root: ROOT, protectedPaths: [], testPaths: [], testCommand: '', editable: ['src/tip.js'],
  });
  const hook = (file: string) => runHook(config, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: file } }));

  it('allows a conflicted file and denies another', () => {
    expect(hook('src/tip.js').stdout).toBe('');
    expect(hook('src/other.js').stdout).toContain('deny');
  });
});

describe('the Integrator on the command line', () => {
  const agents = loadAgents({ relayRoot: REPO_ROOT, targetDir: tempDir() });
  const lines = (...messages: object[]) => messages.map((m) => `${JSON.stringify(m)}\n`).join('');
  const reply = (structured_output: unknown): Reply => ({
    stdout: lines(
      { type: 'system', subtype: 'init', tools: [], permissionMode: 'dontAsk', apiKeySource: 'none' },
      { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.01, structured_output, usage: {}, permission_denials: [] },
    ),
  });

  async function call(output: unknown) {
    const dir = tempDir();
    const agentCall: AgentCall = {
      callId: 'integrator:T1:1', role: 'integrator', agentId: 'integrator:T1', taskId: 'T1', attempt: 1,
      definition: agents.integrator!, prompt: 'Resolve.',
      input: { specPath: join(dir, 'spec.md'), task: null, answers: [], feedback: [], planErrors: [], conflicts: EDITABLE },
      cwd: dir, runDir: join(dir, '.relay', 'runs', 'r'), protectedPaths: [], editable: EDITABLE,
      commands: DEFAULT_CONFIG.commands, testPaths: DEFAULT_CONFIG.testPaths, limits: DEFAULT_CONFIG.budget,
    };
    const fake = fakeSpawner(() => reply(output));
    const runner = new ClaudeCodeRunner({ hookScript: 'hook-main.js', spawn: fake.spawn, env: {} });
    const events: RunnerEvent[] = [];
    let error: Error | null = null;
    try {
      for await (const event of runner.run(agentCall, new AbortController().signal)) events.push(event);
    } catch (caught) {
      error = caught as Error;
    }
    return { args: fake.processes[0]!.args, events, error };
  }

  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
  const list = (args: string[], name: string) => {
    const rest = args.slice(args.indexOf(name) + 1);
    const end = rest.findIndex((a) => a.startsWith('--'));
    return args.includes(name) ? rest.slice(0, end < 0 ? rest.length : end) : [];
  };

  it('gets reading and Edit, allowed for the conflicted files only, and no shell', async () => {
    const { args } = await call({ merged: true, output: 'resolved' });
    expect(flag(args, '--tools')).toBe('Read,Grep,Glob,Edit');
    expect(list(args, '--allowedTools')).toEqual(['Edit(./src/tip.js)', 'Edit(./docs/a b.md)']);
  });

  it('returns whether it resolved the conflict', async () => {
    const done = await call({ merged: true, output: 'kept both' });
    expect(done.events.at(-1)).toEqual({ type: 'result', result: { kind: 'integrate', merged: true, output: 'kept both' } });
    const gave = await call({ merged: false, output: 'they contradict' });
    expect(gave.events.at(-1)).toMatchObject({ result: { merged: false } });
    expect((await call({ merged: 'yes' })).error?.message).toMatch(/structured/i);
  });

  it('has an agent file that matches what it is given', () => {
    expect(agents.integrator!.allowedTools).toEqual(['Read', 'Grep', 'Glob', 'Edit']);
    expect(agents.integrator!.systemPrompt).toMatch(/conflict/i);
  });
});
