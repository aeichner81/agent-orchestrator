// AC-10, AC-25, AC-34: `relay run` and `relay resume` with real-run wiring. The agents and Git
// are fakes, injected where bin.ts would use the Claude runner and local Git (AC-9).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FakeRunner, parseEventLog, type Runner, type Workspace,
} from '@agent-relay/core';
import { afterAll, describe, expect, it } from 'vitest';
import { put, removeTempDirs, REPO_ROOT, tempDir } from '../../core/test/support/tmp.js';
import { main } from '../src/main.js';
import type { CliIo } from '../src/prompts.js';

afterAll(removeTempDirs);

const demo = JSON.parse(readFileSync(join(REPO_ROOT, 'fixtures/fake-runs/demo.json'), 'utf8')) as unknown;
const SPEC = join(REPO_ROOT, 'fixtures/sample-spec/SPEC.md');

const workspace = (overrides: Partial<Workspace> = {}): Workspace => ({
  checkStartable: async () => {},
  checkResumable: async () => {},
  hideRelayFolder: async () => {},
  prepare: async () => {},
  commitAll: async () => 'abcdef1234567890',
  ...overrides,
});

interface Setup {
  replies?: string[];
  runner?: Runner;
  workspace?: Workspace;
  preflight?: () => Promise<{ cliVersion: string }>;
  env?: Record<string, string>;
  signal?: AbortSignal;
  ask?: CliIo['ask'];
}

function cli(cwd: string, setup: Setup = {}) {
  const output: string[] = [];
  const used: string[] = [];
  const replies = [...(setup.replies ?? ['half up', 'first people', 'a'])];
  const io: CliIo = {
    cwd,
    relayRoot: REPO_ROOT,
    out: (line) => void output.push(line),
    ask: setup.ask ?? (async (prompt) => {
      const reply = replies.shift();
      if (reply === undefined) throw new Error(`Ran out of replies at: ${prompt}`);
      return reply;
    }),
    env: setup.env ?? {},
    ...(setup.signal ? { signal: setup.signal } : {}),
    real: () => {
      used.push('real');
      const fake = setup.runner ?? new FakeRunner(demo);
      return {
        runner: Object.assign(
          { run: fake.run.bind(fake) },
          { preflight: setup.preflight ?? (async () => ({ cliVersion: '2.1.328' })) },
        ),
        workspace: setup.workspace ?? workspace(),
      };
    },
  };
  return { io, output, used, replies, text: () => output.join('\n') };
}

const runsIn = (repo: string) => readdirSync(join(repo, '.relay', 'runs'));
const eventsOf = (repo: string) =>
  parseEventLog(readFileSync(join(repo, '.relay', 'runs', runsIn(repo)[0]!, 'events.jsonl'), 'utf8')).events;
const realRun = (repo: string) => ['run', '--spec', SPEC, '--repo', repo];

const failingBuilder = (): Runner => {
  const fake = new FakeRunner(demo);
  return {
    async *run(call, signal) {
      if (call.role === 'builder') throw new Error('claude reported an error: overloaded');
      yield* fake.run(call, signal);
    },
  };
};

describe('relay run --spec', () => {
  it('asks, plans, builds one task and exits 0 (AC-10, AC-11)', async () => {
    const repo = tempDir();
    const run = cli(repo);
    expect(await main(realRun(repo), run.io)).toBe(0);
    expect(run.replies).toEqual([]);
    expect(eventsOf(repo)[0]).toMatchObject({
      type: 'run_started', payload: { demo: false, scope: 'first_task', cliVersion: '2.1.328' },
    });
    expect(run.text()).toMatch(/built_one_task/);
    expect(run.text()).toMatch(/Built T1.*not been tested or reviewed/s);
    expect(readFileSync(join(repo, '.relay/answers.md'), 'utf8')).toContain('first people');
  });

  it('warns that the guard is not a sandbox', async () => {
    const repo = tempDir();
    const run = cli(repo);
    await main(realRun(repo), run.io);
    expect(run.text()).toMatch(/not a sandbox.*throwaway/is);
  });

  it('shows what each agent is doing, and each block', async () => {
    const repo = tempDir();
    const fake = new FakeRunner(demo);
    const run = cli(repo, {
      runner: {
        async *run(call, signal) {
          if (call.role === 'builder') {
            yield { type: 'tool_used', tool: 'Bash', summary: 'git push' };
            yield { type: 'tool_blocked', tool: 'Bash', summary: 'git push', reason: 'git push is blocked' };
          }
          yield* fake.run(call, signal);
        },
      },
    });
    await main(realRun(repo), run.io);
    expect(run.text()).toMatch(/analyst: the spec/);
    expect(run.text()).toMatch(/builder: T1/);
    expect(run.text()).toMatch(/Bash git push/);
    expect(run.text()).toMatch(/Blocked Bash: git push is blocked/);
    expect(run.text()).toMatch(/Committed abcdef1/);
  });

  it('says when it removes billing variables (D41)', async () => {
    const repo = tempDir();
    const run = cli(repo, { env: { ANTHROPIC_API_KEY: 'secret-value-123' } });
    await main(realRun(repo), run.io);
    expect(run.text()).toMatch(/ANTHROPIC_API_KEY.*removed/s);
    expect(run.text()).not.toContain('secret-value-123');
  });

  it('pauses with exit code 2 and says how to resume (NFR-6)', async () => {
    const repo = tempDir();
    const run = cli(repo, { runner: failingBuilder() });
    expect(await main(realRun(repo), run.io)).toBe(2);
    expect(run.text()).toContain('overloaded');
    expect(run.text()).toContain(`relay resume ${runsIn(repo)[0]} --repo "${repo}"`);
  });

  it.each<[string, Setup, RegExp]>([
    ['the checks before the first call fail', { preflight: async () => { throw new Error('Claude Code is not signed in.'); } }, /not signed in/],
    ['the target has uncommitted changes (AC-25)', { workspace: workspace({ checkStartable: async () => { throw new Error('The target has uncommitted changes.'); } }) }, /uncommitted/],
  ])('creates nothing if %s', async (_name, setup, message) => {
    const repo = tempDir();
    const run = cli(repo, setup);
    expect(await main(realRun(repo), run.io)).toBe(1);
    expect(run.text()).toMatch(message);
    expect(readdirSync(repo)).toEqual([]);
  });

  it.each([
    ['sdk', /Phase 3/],
    ['fake', /--demo/],
  ])('refuses runner "%s" (AC-34)', async (runner, message) => {
    const repo = tempDir();
    put(repo, 'relay.config.json', JSON.stringify({ runner }));
    const run = cli(repo);
    expect(await main(realRun(repo), run.io)).toBe(1);
    expect(run.text()).toMatch(message);
    expect(run.used).toEqual([]);
  });

  it('uses the Claude runner when no runner is set (AC-34)', async () => {
    const repo = tempDir();
    const run = cli(repo);
    await main(realRun(repo), run.io);
    expect(run.used).toEqual(['real']);
  });

  it('warns about a plan edit that was not reloaded (AC-13)', async () => {
    const repo = tempDir();
    const path = join(repo, '.relay/plan/tasks.json');
    let asked = 0;
    const run = cli(repo, {
      ask: async (prompt) => {
        if (prompt.startsWith('>')) return 'half up';
        if (++asked === 1) put(repo, '.relay/plan/tasks.json', readFileSync(path, 'utf8').replace('Tip and total', 'Edited'));
        return 'a';
      },
    });
    expect(await main(realRun(repo), run.io)).toBe(0);
    expect(asked).toBe(2);
    expect(run.text()).toMatch(/changed but not reloaded/);
  });

  it('drops a waiting prompt when interrupted, and says how to resume', async () => {
    const repo = tempDir();
    const controller = new AbortController();
    let dropped = false;
    const run = cli(repo, {
      signal: controller.signal,
      ask: (_prompt, signal) =>
        new Promise<string>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            dropped = true;
            reject(new Error('aborted'));
          });
          setImmediate(() => controller.abort());
        }),
    });
    expect(await main(realRun(repo), run.io)).toBe(2);
    expect(dropped).toBe(true);
    expect(run.text()).toMatch(/interrupted/i);
    expect(run.text()).toContain('relay resume');
    expect(eventsOf(repo).map((e) => e.type)).not.toContain('run_paused');
  });
});

describe('relay resume (AC-6)', () => {
  async function paused() {
    const repo = tempDir();
    await main(realRun(repo), cli(repo, { runner: failingBuilder() }).io);
    return { repo, runId: runsIn(repo)[0]! };
  }

  it('carries on without asking anything again', async () => {
    const { repo, runId } = await paused();
    const run = cli(tempDir(), { replies: [] });
    expect(await main(['resume', runId, '--repo', repo], run.io)).toBe(0);
    expect(run.text()).toMatch(/built_one_task/);
    expect(eventsOf(repo).filter((e) => e.type === 'run_resumed')).toHaveLength(1);
  });

  it('uses the current folder when --repo is left out', async () => {
    const { repo, runId } = await paused();
    expect(await main(['resume', runId], cli(repo, { replies: [] }).io)).toBe(0);
  });

  it('refuses if the target is not ready, and changes nothing', async () => {
    const { repo, runId } = await paused();
    const log = join(repo, '.relay', 'runs', runId, 'events.jsonl');
    const before = readFileSync(log, 'utf8');
    const run = cli(repo, {
      workspace: workspace({ checkResumable: async () => { throw new Error('Switch the target to relay/integration.'); } }),
    });
    expect(await main(['resume', runId], run.io)).toBe(1);
    expect(run.text()).toMatch(/Switch the target/);
    expect(readFileSync(log, 'utf8')).toBe(before);
  });

  it('resumes a paused demo run with the demo agents, without Claude', async () => {
    const repo = tempDir();
    const spec = put(repo, 'other.md', '- AC-1: a\n- AC-99: b\n');
    await main(['run', '--demo', '--spec', spec], cli(repo).io);
    const run = cli(repo);
    expect(await main(['resume', runsIn(repo)[0]!], run.io)).toBe(2);
    expect(run.used).toEqual([]);
  });

  it.each([
    [['resume'], /run ID/],
    [['resume', 'no-such-run'], /no events/i],
    [['resume', '../../somewhere'], /run ID/],
  ])('%j fails clearly and creates nothing', async (argv, message) => {
    const repo = tempDir();
    const run = cli(repo);
    expect(await main(argv, run.io)).toBe(1);
    expect(run.text()).toMatch(message);
    expect(existsSync(join(repo, '.relay'))).toBe(false);
  });
});
