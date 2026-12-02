// AC-33, AC-34, AC-23, NFR-5: the headless Claude runner, tested on recorded real output.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CallLimitError, ClaudeCodeRunner, DEFAULT_CONFIG, FakeRunner, loadAgents, UsageLimitError,
  type AgentCall, type AgentRole, type RunnerEvent,
} from '../src/index.js';
import { fakeSpawner, type Reply } from './support/fake-process.js';
import { put, removeTempDirs, REPO_ROOT, tempDir } from './support/tmp.js';

afterAll(removeTempDirs);

const recording = (name: string) =>
  readFileSync(join(REPO_ROOT, 'fixtures', 'recorded', `${name}.jsonl`), 'utf8');
/** A recording, with the model's reply swapped for one that fits a Relay role. */
const replying = (name: string, output: unknown) =>
  lines(
    ...recording(name)
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const message = JSON.parse(line) as { type: string };
        return message.type === 'result' ? { ...message, structured_output: output } : message;
      }),
  );
const lines = (...messages: object[]) => messages.map((m) => `${JSON.stringify(m)}\n`).join('');

const init = {
  type: 'system', subtype: 'init', tools: [], permissionMode: 'dontAsk', apiKeySource: 'none',
};
const success = (structured_output: unknown) => ({
  type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.02, structured_output,
  usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 7 },
  permission_denials: [],
});

const agents = loadAgents({ relayRoot: REPO_ROOT, targetDir: tempDir() });

function call(role: AgentRole = 'builder', extra: Partial<AgentCall> = {}): AgentCall {
  const dir = tempDir();
  return {
    callId: `${role}:1`, role, agentId: role, taskId: null, attempt: 1,
    definition: agents[role]!,
    prompt: 'Do the work.\nWith "quotes" and a second line.',
    input: { specPath: join(dir, 'spec.md'), task: null, answers: [], feedback: [], planErrors: [] },
    cwd: dir,
    runDir: join(dir, '.relay', 'runs', 'run 1'),
    protectedPaths: [join(dir, 'specs', '001.md')],
    testPaths: DEFAULT_CONFIG.testPaths,
    editable: [],
    commands: DEFAULT_CONFIG.commands,
    limits: DEFAULT_CONFIG.budget,
    ...extra,
  };
}

function runnerFor(reply: Reply, env: Record<string, string> = { PATH: '/bin' }) {
  const fake = fakeSpawner(() => reply);
  const runner = new ClaudeCodeRunner({
    hookScript: join('C:\\Program Files', 'relay', 'hook-main.js'),
    spawn: fake.spawn,
    env,
  });
  return { ...fake, runner };
}

async function collect(reply: Reply, role: AgentRole = 'builder') {
  const setup = runnerFor(reply);
  const events: RunnerEvent[] = [];
  let error: unknown = null;
  try {
    for await (const event of setup.runner.run(call(role), new AbortController().signal)) {
      events.push(event);
    }
  } catch (caught) {
    error = caught;
  }
  return { ...setup, events, error: error as Error | null };
}

const types = (events: RunnerEvent[]) => events.map((e) => e.type);
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
const list = (args: string[], name: string) => {
  const rest = args.slice(args.indexOf(name) + 1);
  const end = rest.findIndex((a) => a.startsWith('--'));
  return args.includes(name) ? rest.slice(0, end < 0 ? rest.length : end) : [];
};

async function argsFor(role: AgentRole, extra: Partial<AgentCall> = {}) {
  const setup = runnerFor({ stdout: lines(init, success({ summary: 's', questions: [] })) });
  const agentCall = call(role, extra);
  try {
    for await (const _ of setup.runner.run(agentCall, new AbortController().signal)) void _;
  } catch {
    // Only the command line matters here.
  }
  return { ...setup.processes[0]!, call: agentCall };
}

describe('the command line', () => {
  it('runs headless in dontAsk mode, isolated from personal settings', async () => {
    const { command, args, cwd, stdin, call: agentCall } = await argsFor('builder');
    expect(command).toBe('claude');
    expect(args[0]).toBe('-p');
    expect(flag(args, '--output-format')).toBe('stream-json');
    expect(args).toContain('--verbose');
    expect(flag(args, '--permission-mode')).toBe('dontAsk');
    expect(flag(args, '--permission-prompts')).toBe('none');
    expect(flag(args, '--setting-sources')).toBe('project');
    expect(args).toContain('--strict-mcp-config');
    expect(flag(args, '--model')).toBe('sonnet');
    expect(cwd).toBe(agentCall.cwd);
    // The prompt goes through stdin, so quoting and length are never a problem.
    expect(stdin).toBe(agentCall.prompt);
    expect(args).not.toContain(agentCall.prompt);
    for (const forbidden of ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--bare']) {
      expect(args).not.toContain(forbidden);
    }
  });

  it('passes the system prompt in a file', async () => {
    const { args } = await argsFor('builder');
    const file = flag(args, '--system-prompt-file')!;
    expect(readFileSync(file, 'utf8')).toBe(agents.builder!.systemPrompt);
    expect(file).not.toMatch(/[:*?"<>|]builder/);
  });

  it('asks for a structured result for each real role', async () => {
    for (const [role, key] of [['analyst', 'questions'], ['planner', 'graph'], ['builder', 'summary']] as const) {
      const { args } = await argsFor(role);
      const schema = JSON.parse(flag(args, '--json-schema')!) as { required: string[] };
      expect(schema.required, role).toContain(key);
    }
  });

  it.each(['analyst', 'planner'] as const)('gives the %s only reading tools (AC-23)', async (role) => {
    // Even a target override that asks for more.
    const greedy = { ...agents[role]!, allowedTools: ['Read', 'Write', 'Bash', 'PowerShell', 'Grep', 'Glob'] };
    const { args } = await argsFor(role, { definition: greedy });
    expect(flag(args, '--tools')).toBe('Read,Grep,Glob');
    expect(list(args, '--allowedTools')).toEqual([]);
  });

  it('lets the Builder edit inside the repo and run only the configured commands', async () => {
    const { args } = await argsFor('builder', {
      commands: { test: 'npm test', lint: 'npm run lint', build: '' },
    });
    expect(flag(args, '--tools')).toBe('Read,Grep,Glob,Edit,Write,Bash');
    expect(list(args, '--allowedTools')).toEqual([
      'Edit(./**)', 'Bash(npm test)', 'Bash(npm test *)', 'Bash(npm run lint)', 'Bash(npm run lint *)',
    ]);
  });

  it('never allows a bare Read, Write, Edit or Bash, which would reach outside the repo', async () => {
    const { args } = await argsFor('builder');
    for (const rule of ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob']) {
      expect(list(args, '--allowedTools')).not.toContain(rule);
    }
  });

  it('adds hard deny rules for git push and .env files', async () => {
    const { args } = await argsFor('builder');
    expect(list(args, '--disallowedTools')).toEqual([
      'Bash(git push)', 'Bash(git push *)', 'Read(./.env*)', 'Read(./**/.env*)',
    ]);
  });

  it('installs the guard so that it fails closed, with no shell and no settings file', async () => {
    const { args, call: agentCall } = await argsFor('builder');
    const settings = JSON.parse(flag(args, '--settings')!) as {
      disableAllHooks: boolean;
      hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<Record<string, unknown>> }> };
    };
    expect(settings.disableAllHooks).toBe(false);
    const [entry] = settings.hooks.PreToolUse;
    expect(entry?.matcher).toBe('*');
    const hook = entry!.hooks[0]!;
    expect(hook).toMatchObject({ type: 'command', command: process.execPath, onFailure: 'block' });
    const [script, encoded] = hook.args as string[];
    expect(script).toContain('hook-main.js');
    expect(JSON.parse(Buffer.from(encoded!, 'base64url').toString('utf8'))).toEqual({
      role: 'builder', root: agentCall.cwd, protectedPaths: agentCall.protectedPaths,
      testPaths: agentCall.testPaths, testCommand: agentCall.commands.test,
    });
  });

  it.each([
    [{ maxTurns: 10, maxBudgetUsd: 1 }, '10', '1'],
    [{ maxTurns: 90, maxBudgetUsd: 9 }, '40', '3'],
    [{ maxTurns: 5, maxBudgetUsd: 9 }, '5', '3'],
  ])('uses the lower of the agent file and the config: %j (D35)', async (limits, turns, usd) => {
    const { args } = await argsFor('builder', { definition: { ...agents.builder!, ...limits } });
    expect(flag(args, '--max-turns')).toBe(turns);
    expect(flag(args, '--max-budget-usd')).toBe(usd);
  });

  it('removes billing and inherited Claude settings from the environment (D41)', async () => {
    const setup = runnerFor(
      { stdout: lines(init, success({ summary: 's' })) },
      {
        PATH: '/bin', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', Anthropic_Base_Url: 'u',
        CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_SIMPLE: '1',
        CLAUDECODE: '1', CLAUDE_CONFIG_DIR: '/cfg', CLAUDE_CODE_GIT_BASH_PATH: '/bash',
      },
    );
    for await (const _ of setup.runner.run(call(), new AbortController().signal)) void _;
    expect(setup.processes[0]!.env).toEqual({
      PATH: '/bin', CLAUDE_CONFIG_DIR: '/cfg', CLAUDE_CODE_GIT_BASH_PATH: '/bash',
    });
  });
});

describe('reading recorded output', () => {
  it('maps a structured result, its tool use and its cost', async () => {
    const { events, error } = await collect({
      stdout: replying('structured-output', { summary: 'read it' }),
    });
    expect(error).toBeNull();
    expect(types(events)).toEqual(['tool_used', 'cost_update', 'result']);
    expect(events[0]).toMatchObject({ tool: 'Read', summary: expect.stringContaining('notes.txt') });
    expect(events[1]).toMatchObject({ costUsd: expect.closeTo(0.00055628, 8) });
    expect(events[2]).toEqual({ type: 'result', result: { kind: 'build', summary: 'read it' } });
  });

  it('counts cached tokens as input', async () => {
    const { events } = await collect({ stdout: lines(init, success({ summary: 's' })) });
    expect(events[0]).toEqual({ type: 'cost_update', costUsd: 0.02, inputTokens: 1110, outputTokens: 7 });
  });

  it('reports each block once, whether the hook or the allow-list made it (AC-5)', async () => {
    const { events } = await collect({ stdout: recording('denials') });
    const blocked = events.filter((e) => e.type === 'tool_blocked');
    expect(blocked).toHaveLength(2);
    expect(blocked[0]).toMatchObject({
      tool: 'Bash', summary: 'git push', reason: expect.stringContaining('SPIKE-GUARD: git push is blocked'),
    });
    expect(blocked[1]).toMatchObject({ tool: 'Bash', reason: expect.stringMatching(/don't ask mode/) });
    expect(blocked[1]!.type === 'tool_blocked' && blocked[1]!.reason.length).toBeLessThan(300);
  });

  it.each([
    ['hook-crash-blocked', 1],
    ['env-rules', 2],
    ['edit-scope', 3],
  ])('finds the blocks in %s', async (name, count) => {
    const { events } = await collect({ stdout: recording(name) });
    expect(events.filter((e) => e.type === 'tool_blocked')).toHaveLength(count);
  });

  it.each([
    ['max-turns', /turns/i],
    ['max-budget', /budget/i],
    ['unknown-model', /model/i],
  ])('fails on the %s recording, after reporting its cost', async (name, message) => {
    const { events, error } = await collect({ stdout: recording(name), exitCode: 1 });
    expect(error?.message).toMatch(message);
    expect(types(events)).toContain('cost_update');
    expect(types(events)).not.toContain('result');
  });

  it('turns the Analyst and Planner replies into results', async () => {
    const analyst = await collect({ stdout: lines(init, success({ questions: ['Which currency?'] })) }, 'analyst');
    expect(analyst.events.at(-1)).toEqual({
      type: 'result', result: { kind: 'questions', questions: ['Which currency?'] },
    });
    const planner = await collect({ stdout: lines(init, success({ graph: { tasks: [] }, planMarkdown: '# P' })) }, 'planner');
    expect(planner.events.at(-1)).toEqual({
      type: 'result', result: { kind: 'plan', graph: { tasks: [] }, planMarkdown: '# P' },
    });
  });

  it('lets a Planner with no structured output use a retry', async () => {
    const { events, error } = await collect({ stdout: lines(init, success(undefined)) }, 'planner');
    expect(error).toBeNull();
    expect(events.at(-1)).toEqual({ type: 'result', result: { kind: 'plan', planMarkdown: '' } });
  });

  it.each(['analyst', 'builder'] as const)('fails a %s with no structured output', async (role) => {
    const { error } = await collect({ stdout: lines(init, success(undefined)) }, role);
    expect(error?.message).toMatch(/structured/i);
  });

  it('tolerates lines and fields it does not know', async () => {
    const stdout = `not json\n${lines(
      init, { type: 'something_new', x: 1 }, { type: 'system', subtype: 'thinking_tokens' },
      { type: 'assistant', message: { content: [{ type: 'thinking' }, { type: 'text', text: 'Working.' }] } },
      success({ summary: 's' }), { type: 'system', subtype: 'task_notification' },
    )}`;
    const { events, error } = await collect({ stdout });
    expect(error).toBeNull();
    expect(types(events)).toEqual(['message', 'cost_update', 'result']);
  });

  it.each([
    ['no result line', { stdout: lines(init), exitCode: 0 }, /without a result/],
    ['a crash', { stdout: '', stderr: 'error: unknown option --x', exitCode: 1 }, /unknown option --x/],
    ['an API key in use', { stdout: lines({ ...init, apiKeySource: 'ANTHROPIC_API_KEY' }), hang: true }, /API key/],
    ['another permission mode', { stdout: lines({ ...init, permissionMode: 'bypassPermissions' }), hang: true }, /permission mode/],
  ])('fails on %s', async (_name, reply, message) => {
    const { error } = await collect(reply);
    expect(error?.message).toMatch(message);
  });
});

// Not recorded: a limit can't be triggered on demand. Built from the documented api_retry
// fields and the observed shape of rate_limit_event (RESEARCH section 12).
describe('usage limits (NFR-6, not recorded)', () => {
  it.each([
    ['a rejected rate_limit_event', { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1796006400, rateLimitType: 'five_hour' } }],
    ['an api_retry with rate_limit', { type: 'system', subtype: 'api_retry', error: 'rate_limit', attempt: 1 }],
    ['a result with status 429', { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: 'limit', total_cost_usd: 0 }],
  ])('stops the call on %s', async (_name, line) => {
    const { error, processes } = await collect({ stdout: lines(init, line), hang: true });
    expect(error).toBeInstanceOf(UsageLimitError);
    expect(processes[0]?.killed).toBe(true);
  });

  it('says when the limit resets, if the CLI says', async () => {
    const { error } = await collect({
      stdout: lines(init, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1796006400 } }),
      hang: true,
    });
    expect(error?.message).toContain(new Date(1796006400 * 1000).toLocaleString());
  });

  it('carries on past an allowed rate_limit_event', async () => {
    const { error } = await collect({
      stdout: lines(init, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }, success({ summary: 's' })),
    });
    expect(error).toBeNull();
  });
});

describe('the Tester and the Reviewer (AC-23, AC-33, D54, D55)', () => {
  it('lets the Tester change only test files and run only the test command', async () => {
    const { args } = await argsFor('tester', {
      commands: { test: 'node --test', lint: 'npm run lint', build: 'npm run build' },
      testPaths: ['spec/**', '**/*.check.js'],
    });
    expect(flag(args, '--tools')).toBe('Read,Grep,Glob,Edit,Write,Bash');
    expect(list(args, '--allowedTools')).toEqual([
      'Edit(./spec/**)', 'Edit(./**/*.check.js)', 'Bash(node --test)', 'Bash(node --test *)',
    ]);
    for (const rule of ['Edit(./**)', 'Edit', 'Write', 'Bash']) {
      expect(list(args, '--allowedTools')).not.toContain(rule);
    }
  });

  it('gives the Tester the default test paths', async () => {
    const { args } = await argsFor('tester');
    expect(list(args, '--allowedTools')).toEqual([
      'Edit(./test/**)', 'Edit(./tests/**)', 'Edit(./**/__tests__/**)', 'Edit(./**/*.test.*)',
      'Edit(./**/*.spec.*)', 'Bash(npm test)', 'Bash(npm test *)',
    ]);
  });

  it('gives the Reviewer reading tools only, even if its agent file asks for more', async () => {
    const greedy = { ...agents.reviewer!, allowedTools: ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash', 'Bash(git diff *)'] };
    const { args } = await argsFor('reviewer', { definition: greedy });
    expect(flag(args, '--tools')).toBe('Read,Grep,Glob');
    expect(list(args, '--allowedTools')).toEqual([]);
    const plain = await argsFor('reviewer');
    expect(flag(plain.args, '--tools')).toBe('Read,Grep,Glob');
  });

  it('asks for a structured result from each', async () => {
    for (const [role, keys] of [['tester', ['passed', 'report']], ['reviewer', ['approved', 'points']]] as const) {
      const { args } = await argsFor(role);
      const schema = JSON.parse(flag(args, '--json-schema')!) as { required: string[]; additionalProperties: boolean };
      expect(schema.required, role).toEqual(keys);
      expect(schema.additionalProperties).toBe(false);
    }
  });

  it('puts the Tester settings into the guard', async () => {
    const { args, call: agentCall } = await argsFor('tester');
    const settings = JSON.parse(flag(args, '--settings')!) as {
      hooks: { PreToolUse: Array<{ hooks: Array<{ args: string[] }> }> };
    };
    const encoded = settings.hooks.PreToolUse[0]!.hooks[0]!.args[1]!;
    expect(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))).toEqual({
      role: 'tester', root: agentCall.cwd, protectedPaths: agentCall.protectedPaths,
      testPaths: DEFAULT_CONFIG.testPaths, testCommand: 'npm test',
    });
  });

  it('turns the Tester and Reviewer replies into results', async () => {
    const tester = await collect({ stdout: lines(init, success({ passed: true, report: 'pass 2' })) }, 'tester');
    expect(tester.events.at(-1)).toEqual({ type: 'result', result: { kind: 'test', passed: true, report: 'pass 2' } });
    const reviewer = await collect(
      { stdout: lines(init, success({ approved: false, points: ['1. Round to cents'] })) }, 'reviewer',
    );
    expect(reviewer.events.at(-1)).toEqual({
      type: 'result', result: { kind: 'review', approved: false, points: ['1. Round to cents'] },
    });
    const approved = await collect({ stdout: lines(init, success({ approved: true, points: [] })) }, 'reviewer');
    expect(approved.events.at(-1)).toMatchObject({ result: { kind: 'review', approved: true } });
  });

  it.each([
    ['tester', undefined],
    ['tester', { passed: true }],
    ['tester', { passed: true, report: '' }],
    ['reviewer', undefined],
    ['reviewer', { approved: false, points: [] }],
    ['reviewer', { approved: 'yes', points: [] }],
  ] as const)('fails a %s whose reply is %j', async (role, output) => {
    const { error } = await collect({ stdout: lines(init, success(output)) }, role);
    expect(error?.message).toMatch(/structured/i);
  });

  it('reads the recorded Tester run: writes outside the test files are blocked (AC-5, AC-23)', async () => {
    const { events, error } = await collect({ stdout: recording('tester-scope') }, 'tester');
    expect(error).toBeNull();
    const blocked = events.filter((e) => e.type === 'tool_blocked');
    expect(blocked.map((e) => e.type === 'tool_blocked' && e.tool)).toEqual(['Write', 'Edit']);
    expect(blocked[0]).toMatchObject({ summary: expect.stringContaining('hack.js'), reason: expect.stringMatching(/don't ask mode/) });
    const result = events.at(-1);
    expect(result).toMatchObject({ type: 'result', result: { kind: 'test', passed: true } });
    expect(result?.type === 'result' && result.result.kind === 'test' && result.result.report).toMatch(/pass 2/);
  });

  it('reads the recorded Reviewer run: a tool it was not given is a logged block', async () => {
    const { events, error } = await collect({ stdout: recording('reviewer-readonly') }, 'reviewer');
    expect(error).toBeNull();
    const blocked = events.filter((e) => e.type === 'tool_blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ tool: 'Bash', summary: 'git diff HEAD~1', reason: expect.stringMatching(/No such tool/) });
    expect(events.at(-1)).toMatchObject({ result: { kind: 'review', approved: false } });
  });
});

describe('a call that hits its cap (AC-24)', () => {
  it.each([
    ['max-turns', 'call_turns'],
    ['max-budget', 'call_usd'],
  ] as const)('is a CallLimitError for the %s recording', async (name, cap) => {
    const { error } = await collect({ stdout: recording(name), exitCode: 1 });
    expect(error).toBeInstanceOf(CallLimitError);
    expect((error as CallLimitError).cap).toBe(cap);
  });

  it('is not one for an unknown model', async () => {
    const { error } = await collect({ stdout: recording('unknown-model'), exitCode: 1 });
    expect(error).not.toBeInstanceOf(CallLimitError);
    expect(error).not.toBeInstanceOf(UsageLimitError);
  });
});

describe('stopping', () => {
  it('kills the process when the call is aborted', async () => {
    const setup = runnerFor({ stdout: lines(init), hang: true });
    const controller = new AbortController();
    const running = (async () => {
      for await (const _ of setup.runner.run(call(), controller.signal)) void _;
    })();
    while (setup.processes.length === 0) await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await expect(running).rejects.toThrow(/abort/i);
    expect(setup.processes[0]?.killed).toBe(true);
  });
});

describe('the same interaction gives the same event types (AC-33)', () => {
  it('through the FakeRunner and the Claude parser', async () => {
    const real = await collect({ stdout: replying('denials', { summary: 'done' }) });
    const fake = new FakeRunner({
      calls: [{
        role: 'builder',
        events: real.events
          .filter((e) => e.type !== 'result')
          .map((e) => structuredClone(e)),
        result: { kind: 'build', summary: 'done' },
      }],
    });
    const scripted: RunnerEvent[] = [];
    for await (const event of fake.run(call(), new AbortController().signal)) scripted.push(event);
    expect(types(real.events)).toEqual(types(scripted));
    expect(types(real.events)).toEqual([
      'tool_used', 'tool_blocked', 'tool_used', 'tool_blocked', 'tool_used', 'message', 'cost_update', 'result',
    ]);
  });
});

describe('checks before the first call', () => {
  const answers = (overrides: Record<string, Reply> = {}) =>
    fakeSpawner(({ command, args }) => {
      if (command === process.execPath) {
        return overrides.hook ?? { stdout: '{"hookSpecificOutput":{"permissionDecision":"deny"}}' };
      }
      if (args[0] === '--version') return overrides.version ?? { stdout: '2.1.328 (Claude Code)\n' };
      return overrides.auth ?? { stdout: '{"loggedIn":true,"authMethod":"claude.ai"}' };
    });
  const check = (overrides: Record<string, Reply> = {}) => {
    const fake = answers(overrides);
    const hookScript = put(tempDir(), 'hook-main.js', '');
    return new ClaudeCodeRunner({ hookScript, spawn: fake.spawn, env: {} }).preflight(tempDir());
  };

  it('returns the CLI version', async () => {
    await expect(check()).resolves.toEqual({ cliVersion: '2.1.328' });
  });

  it.each<[string, Record<string, Reply>, RegExp]>([
    ['an older CLI, which may ignore onFailure', { version: { stdout: '2.1.300 (Claude Code)' } }, /2\.1\.328 or later/],
    ['no sign-in', { auth: { stdout: '{"loggedIn":false}', exitCode: 1 } }, /sign in/i],
    ['a sign-in that bills per token', { auth: { stdout: '{"loggedIn":true,"authMethod":"api_key"}' } }, /subscription/i],
    ['a guard that allows the probe', { hook: { stdout: '' } }, /guard/i],
    ['a guard that crashes', { hook: { exitCode: 1, stderr: 'Cannot find module' } }, /guard/i],
  ])('refuses %s', async (_name, overrides, message) => {
    await expect(check(overrides)).rejects.toThrow(message);
  });
});
