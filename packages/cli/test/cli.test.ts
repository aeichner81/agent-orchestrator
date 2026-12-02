// AC-1: `relay run --demo`. Also AC-11, AC-13 and AC-14 through the CLI's prompts.
// main() runs in-process, because the test setup blocks child processes (AC-9).
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeRunner, NodeStore, parseEventLog, startRun, type RelayEvent } from '@agent-relay/core';
import { afterAll, describe, expect, it } from 'vitest';
import { peakAgents } from '../../core/test/support/timeline.js';
import { put, removeTempDirs, REPO_ROOT, tempDir } from '../../core/test/support/tmp.js';
import { main } from '../src/main.js';
import { createPromptOperator } from '../src/prompts.js';

afterAll(removeTempDirs);

function io(cwd: string, answer: (prompt: string) => string = noInput) {
  const output: string[] = [];
  const prompts: string[] = [];
  return {
    output,
    prompts,
    text: () => output.join('\n'),
    relayRoot: REPO_ROOT,
    cwd,
    out: (line: string) => void output.push(line),
    ask: async (prompt: string) => {
      prompts.push(prompt);
      return answer(prompt);
    },
  };
}
function noInput(prompt: string): string {
  throw new Error(`The demo must not ask for input, but asked: ${prompt}`);
}

const runDirOf = (repo: string) => {
  const runs = join(repo, '.relay', 'runs');
  return join(runs, readdirSync(runs)[0]!);
};
const eventsOf = (repo: string) =>
  parseEventLog(readFileSync(join(runDirOf(repo), 'events.jsonl'), 'utf8')).events;

function compact(event: RelayEvent): string {
  switch (event.type) {
    case 'agent_started': return `start ${event.agent}`;
    case 'task_status': return event.payload.status;
    case 'verdict': return `${event.payload.role} ${event.payload.verdict} r${event.payload.round}`;
    case 'handoff': return `handoff ${event.payload.from} > ${event.payload.to}`;
    case 'gate': return `gate ${event.payload.gate} ${event.payload.decision}`;
    case 'run_finished': return `finished ${event.payload.outcome}`;
    case 'message': return event.payload.kind;
    default: return event.type;
  }
}

const KEY = new Set([
  'run_started', 'agent_started', 'message', 'plan_accepted', 'gate', 'task_status', 'verdict',
  'handoff', 'merge', 'run_finished',
]);

/** What happens to a task that passes first time, in order. */
const cleanTask = (id: string) => [
  'building', `start builder:${id}`, `handoff builder:${id} > tester:${id}`,
  'testing', `start tester:${id}`, 'tester pass r1', `handoff tester:${id} > reviewer:${id}`,
  'in_review', `start reviewer:${id}`, 'reviewer approve r1', `handoff reviewer:${id} > integrator:${id}`,
  'integrating', `start integrator:${id}`, 'merge', 'done',
];
const REJECTED_TASK = [
  'building', 'start builder:T3', 'handoff builder:T3 > tester:T3',
  'testing', 'start tester:T3', 'tester pass r1', 'handoff tester:T3 > reviewer:T3',
  'in_review', 'start reviewer:T3', 'reviewer request_changes r1', 'handoff reviewer:T3 > builder:T3',
  'building', 'start builder:T3', 'handoff builder:T3 > tester:T3',
  'testing', 'start tester:T3', 'tester pass r2', 'handoff tester:T3 > reviewer:T3',
  'in_review', 'start reviewer:T3', 'reviewer approve r2', 'handoff reviewer:T3 > integrator:T3',
  'integrating', 'start integrator:T3', 'merge', 'done',
];

describe('AC-1: relay run --demo', () => {
  it('completes the whole pipeline with no input, writing the full event sequence', async () => {
    const repo = tempDir();
    const cli = io(tempDir());
    expect(await main(['run', '--demo', '--repo', repo], cli)).toBe(0);

    const events = eventsOf(repo);
    const key = events.filter((e) => KEY.has(e.type));
    // The run-level sequence, before and after the tasks.
    expect(key.filter((e) => e.taskId === null).map(compact)).toEqual([
      'run_started', 'start analyst', 'answer', 'answer', 'answers_saved', 'start planner',
      'plan_accepted', 'gate plan approve', 'gate final approve', 'finished completed',
    ]);
    // Each task's own sequence. How parallel tasks interleave is not fixed.
    const historyOf = (id: string) => key.filter((e) => e.taskId === id).map(compact);
    for (const id of ['T1', 'T2', 'T4']) expect(historyOf(id)).toEqual(cleanTask(id));
    expect(historyOf('T3')).toEqual(REJECTED_TASK);
    expect(peakAgents(events, 'builder')).toBe(2);
  });

  it('writes every output file into a repo path with spaces', async () => {
    const repo = tempDir();
    expect(repo).toContain(' ');
    const cli = io(repo);
    // No --repo: the current folder is the target (D26).
    expect(await main(['run', '--demo'], cli)).toBe(0);
    const runDir = runDirOf(repo);
    for (const file of ['events.jsonl', 'run.json', 'REPORT.md']) {
      expect(existsSync(join(runDir, file)), file).toBe(true);
    }
    for (const file of ['.relay/answers.md', '.relay/plan/PLAN.md', '.relay/plan/tasks.json']) {
      expect(existsSync(join(repo, file)), file).toBe(true);
    }
    expect(readFileSync(join(repo, '.relay/answers.md'), 'utf8')).toContain('Round half up');
    const report = readFileSync(join(runDir, 'REPORT.md'), 'utf8');
    expect(report).toContain('T3, round 1, by the reviewer');
    expect(report).toMatch(/estimated equivalent API cost/i);
    expect(cli.text()).toContain('Split the bill');
    expect(cli.text()).toContain(join(runDir, 'REPORT.md'));
    expect(cli.text()).toMatch(/demo/i);
  });

  it('can be run twice in the same repo', async () => {
    const repo = tempDir();
    expect(await main(['run', '--demo'], io(repo))).toBe(0);
    expect(await main(['run', '--demo'], io(repo))).toBe(0);
    expect(readdirSync(join(repo, '.relay', 'runs'))).toHaveLength(2);
  });

  it('returns 2 when an agent call fails and the run pauses (D32)', async () => {
    const repo = tempDir();
    // The demo's answers don't cover a spec with an extra criterion.
    const spec = put(repo, 'other.md', '- AC-1: a\n- AC-99: b\n');
    const cli = io(repo);
    expect(await main(['run', '--demo', '--spec', spec], cli)).toBe(2);
    expect(cli.text()).toMatch(/AC-99/);
  });
});

describe('command-line errors', () => {
  it.each([
    [['run'], /--spec.*--demo/s],
    [['run', '--spec', 'SPEC.md'], /spec not found/i],
    [['resume', 'abc'], /no events/i],
    [['run', '--demo', '--port', '5000'], /relay ui/],
    [['dance'], /unknown command.*dance/i],
    [['run', '--demo', '--fast'], /--fast/],
    [['run', '--demo', '--repo'], /--repo/],
    [['run', '--demo', '--spec', 'missing.md'], /spec not found/i],
    [['run', '--demo', '--repo', 'no such folder'], /not a folder/i],
  ])('%j fails with a clear message and creates nothing', async (argv, message) => {
    const cwd = tempDir();
    const cli = io(cwd);
    expect(await main(argv, cli)).toBe(1);
    expect(cli.text()).toMatch(message);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it.each([[[]], [['--help']], [['run', '--help']]])('%j prints the usage', async (argv) => {
    const cli = io(tempDir());
    expect(await main(argv, cli)).toBe(0);
    expect(cli.text()).toContain('relay run --demo');
  });
});

describe('interactive prompts (AC-11, AC-13, AC-14)', () => {
  const demo = JSON.parse(readFileSync(join(REPO_ROOT, 'fixtures/fake-runs/demo.json'), 'utf8')) as unknown;

  type Replies = Array<string | (() => string)>;

  /** Runs the demo agents with the real prompts, replying with `replies` in order. */
  async function interactive(script: Replies | ((repo: string) => Replies), config?: object) {
    const repo = tempDir();
    const replies = typeof script === 'function' ? script(repo) : [...script];
    if (config) put(repo, 'relay.config.json', JSON.stringify(config));
    const cli = io(repo, (prompt) => {
      const reply = replies.shift();
      if (reply === undefined) throw new Error(`Ran out of replies at: ${prompt}`);
      return typeof reply === 'function' ? reply() : reply;
    });
    const result = await startRun(
      { specPath: join(REPO_ROOT, 'fixtures/sample-spec/SPEC.md'), targetDir: repo },
      { relayRoot: REPO_ROOT, runner: new FakeRunner(demo), operator: createPromptOperator(cli), store: new NodeStore() },
    );
    expect(replies, 'unused replies').toEqual([]);
    return { repo, cli, result, events: eventsOf(repo) };
  }
  const decisions = (events: RelayEvent[]) =>
    events.flatMap((e) => (e.type === 'gate' ? [`${e.payload.gate} ${e.payload.decision}`] : []));

  it('asks the questions one at a time, repeating an empty one, then takes both gates', async () => {
    const { cli, result, repo } = await interactive(['half up', '   ', 'first people', 'a', 'a']);
    expect(result.outcome).toBe('completed');
    expect(cli.text()).toContain('Question 1 of 2: How should half a cent be rounded?');
    expect(cli.text()).toContain('Question 2 of 2');
    expect(readFileSync(join(repo, '.relay/answers.md'), 'utf8')).toContain('first people');
  });

  it('shows the plan with approve, reject and reload, and repeats on anything else', async () => {
    const { cli, result, events } = await interactive(['x', 'y', 'maybe', 'reject']);
    expect(result.outcome).toBe('rejected');
    expect(decisions(events)).toEqual(['plan reject']);
    for (const text of ['T1', 'Tip and total', 'AC-1, AC-2', 'T2, T3', 'tasks.json']) {
      expect(cli.text()).toContain(text);
    }
    expect(cli.prompts.filter((p) => /\[a\]pprove.*\[r\]eject.*re\[l\]oad/.test(p))).toHaveLength(2);
  });

  it('reloads an edited plan, showing errors and then the accepted edit', async () => {
    type Graph = { tasks: Array<{ title: string; size: string }> };
    const edit = (repo: string, change: Partial<Graph['tasks'][number]>) => () => {
      const path = join(repo, '.relay/plan/tasks.json');
      const graph = JSON.parse(readFileSync(path, 'utf8')) as Graph;
      Object.assign(graph.tasks[0]!, change);
      writeFileSync(path, JSON.stringify(graph));
      return 'l';
    };
    const { cli, events } = await interactive((repo) => [
      'one',
      'two',
      edit(repo, { size: 'L' }),
      edit(repo, { size: 'M', title: 'Tip, total and rounding' }),
      'a',
      'a',
    ]);
    expect(cli.text()).toMatch(/T1 is sized L/);
    expect(cli.text()).toMatch(/last valid plan/i);
    expect(cli.text()).toContain('Tip, total and rounding');
    expect(decisions(events)).toEqual(['plan reload', 'plan reload', 'plan approve', 'final approve']);
  });

  const needsHuman = { maxReviewRounds: 0 };

  it('offers retry with a note for a Needs-human task', async () => {
    const { result, cli, events } = await interactive(['1', '2', 'a', 'r', '', 'Use whole cents', 'a'], needsHuman);
    expect(result.outcome).toBe('completed');
    expect(result.state.tasks.T3?.status).toBe('done');
    expect(decisions(events)).toContain('needs_human retry');
    expect(cli.text()).toContain('adds up to 9.99');
  });

  it('offers skip, then lists the blocked task at Gate 2', async () => {
    const { result, cli } = await interactive(['1', '2', 'a', 's', 'r'], needsHuman);
    expect(result.state.finalGate).toBe('reject');
    expect(cli.text()).toMatch(/Needs a human: T3/);
    expect(cli.text()).toMatch(/Blocked: T4/);
    expect(cli.text()).toMatch(/estimated/i);
  });

  it('offers stop', async () => {
    const { result } = await interactive(['1', '2', 'a', 't'], needsHuman);
    expect(result.outcome).toBe('stopped');
  });
});
