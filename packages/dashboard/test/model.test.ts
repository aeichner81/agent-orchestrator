// AC-36, AC-37, AC-38, AC-39: what the dashboard shows, worked out from events the real engine wrote.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resumeRun, startRun, type RelayEvent } from '@agent-relay/core';
import { changesRequested, harness, readEvents, testFails, type HarnessOptions } from '../../core/test/support/harness.js';
import { task } from '../../core/test/support/graphs.js';
import { removeTempDirs } from '../../core/test/support/tmp.js';
import { fakeWorkspace, passingChecks } from '../../core/test/support/workspace.js';
import { buildModel, money, shortPaths, type Model } from '../src/model/model.js';

afterAll(removeTempDirs);

async function eventsOf(options: HarnessOptions, real = false) {
  const setup = await harness(options);
  if (real) {
    setup.deps.workspace = fakeWorkspace().workspace;
    setup.deps.checks = passingChecks();
  }
  const result = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
  return { ...setup, result, events: await readEvents(setup.store, result.runDir) };
}

const rework: HarnessOptions = {
  tasks: [task('T1', { title: 'Tip' }), task('T2', { title: 'Total' })],
  questions: ['Which currency?'],
  costUsd: 0.5,
  overrides: { 'tester:T1:1': testFails('expected 5, got 4'), 'reviewer:T1:1': changesRequested('Round to cents') },
};

let model: Model;
let events: RelayEvent[];
beforeAll(async () => {
  events = (await eventsOf(rework)).events;
  model = buildModel(events);
});

const blocksIn = (m: Model, lane: string) => m.blocks.filter((b) => b.lane === lane);

describe('an empty log', () => {
  it('has nothing to show yet', () => {
    expect(buildModel([])).toMatchObject({ run: null, lanes: [], blocks: [], arrows: [], steps: 0 });
  });
});

describe('swimlanes (AC-36, D69, D72)', () => {
  it('has one lane for each agent instance, in the order they appeared', () => {
    const ids = model.lanes.map((l) => l.id);
    expect(ids.slice(0, 2)).toEqual(['analyst', 'planner']);
    expect(ids).toEqual(expect.arrayContaining(['builder:T1', 'tester:T1', 'reviewer:T1', 'integrator:T1', 'builder:T2']));
    expect(new Set(ids).size).toBe(ids.length);
    expect(model.lanes.find((l) => l.id === 'builder:T1')?.label).toBe('Builder T1');
  });

  it('has a block for each call, placed in order of events', () => {
    expect(blocksIn(model, 'builder:T1')).toHaveLength(3);
    for (const block of model.blocks) {
      expect(block.status).toBe('done');
      expect(block.end).toBeGreaterThan(block.start);
      expect(block.end!).toBeLessThanOrEqual(model.steps);
    }
    const [first, second] = blocksIn(model, 'builder:T1');
    expect(second!.start).toBeGreaterThanOrEqual(first!.end!);
    expect(first!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('draws each handoff as an arrow between lanes', () => {
    const arrow = model.arrows.find((a) => a.from.lane === 'builder:T1' && a.to.lane === 'tester:T1')!;
    expect(arrow.rejection).toBe(false);
    expect(arrow.to.step).toBe(blocksIn(model, 'tester:T1')[0]!.start);
    expect(arrow.from.step).toBeLessThanOrEqual(arrow.to.step);
  });

  it('draws rejections as return arrows labelled with the reason', () => {
    const back = model.arrows.filter((a) => a.rejection);
    expect(back.map((a) => [a.from.lane, a.to.lane, a.label])).toEqual([
      ['tester:T1', 'builder:T1', 'tests failed'],
      ['reviewer:T1', 'builder:T1', 'changes requested'],
    ]);
    expect(back[1]!.details).toEqual(['Round to cents']);
  });

  it('adds a lane for the operator when work is handed to them', async () => {
    const run = await eventsOf({
      tasks: [task('T1')], config: { maxReviewRounds: 0 }, overrides: { 'reviewer:T1:1': changesRequested('no') },
    });
    const m = buildModel(run.events);
    expect(m.lanes.map((l) => l.id)).toContain('operator');
    expect(m.arrows.at(-1)).toMatchObject({ rejection: true, to: { lane: 'operator' } });
  });

  it('shows two Builders at work at once', async () => {
    const run = await eventsOf({ tasks: [task('T1'), task('T2')] }, true);
    const m = buildModel(run.events);
    const [a] = blocksIn(m, 'builder:T1');
    const [b] = blocksIn(m, 'builder:T2');
    expect(a!.start).toBeLessThan(b!.end!);
    expect(b!.start).toBeLessThan(a!.end!);
  });

  it('works for any part of a log, as replay will need', () => {
    for (let n = 0; n <= events.length; n++) {
      const part = buildModel(events.slice(0, n));
      for (const block of part.blocks) expect(block.start).toBeLessThanOrEqual(part.steps);
      for (const arrow of part.arrows) expect(part.lanes.map((l) => l.id)).toContain(arrow.to.lane);
    }
  });
});

describe('a failed call, a pause and a resume', () => {
  it('marks the block failed, then runs it again', async () => {
    const setup = await harness({ tasks: [task('T1')] });
    const good = setup.deps.runner;
    setup.deps.runner = {
      async *run(call, signal) {
        if (call.role === 'tester') throw new Error('overloaded');
        yield* good.run(call, signal);
      },
    };
    const paused = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
    const first = buildModel(await readEvents(setup.store, paused.runDir));
    expect(blocksIn(first, 'tester:T1')).toMatchObject([{ status: 'failed' }]);
    expect(first.meters.status).toBe('paused');
    expect(first.meters.message).toContain('overloaded');
    expect(first.meters.resumeCommand).toBe(`relay resume run-1 --repo "${setup.targetDir}"`);

    setup.deps.runner = good;
    await resumeRun({ targetDir: setup.targetDir, runId: 'run-1' }, setup.deps);
    const after = buildModel(await readEvents(setup.store, paused.runDir));
    expect(blocksIn(after, 'tester:T1').map((b) => b.status)).toEqual(['failed', 'done']);
    expect(new Set(after.blocks.map((b) => b.key)).size).toBe(after.blocks.length);
    expect(after.meters.resumeCommand).toBeNull();
  });

  it('marks a call that never finished as interrupted', () => {
    const cut = events.findIndex((e) => e.type === 'agent_started' && e.payload.role === 'builder');
    const started = events.slice(0, cut + 1);
    expect(buildModel(started).blocks.at(-1)).toMatchObject({ status: 'running', end: null });
    const resumed = [...started, { ts: started.at(-1)!.ts, agent: 'engine', taskId: null, type: 'run_resumed', payload: {} } as RelayEvent];
    expect(buildModel(resumed).blocks.at(-1)).toMatchObject({ status: 'interrupted' });
  });
});

describe('the detail of a block (AC-38)', () => {
  it('has the prompt summary, the verdict and the diff file', () => {
    const [first] = blocksIn(model, 'reviewer:T1');
    expect(first!.promptSummary).toMatch(/reviewer: T1 "Tip"/);
    expect(first!.verdict).toMatchObject({ verdict: 'request_changes', details: ['Round to cents'] });
    expect(first!.diffName).toBe('reviewer-T1-1.patch');
    expect(blocksIn(model, 'analyst')[0]!.diffName).toBeNull();
    expect(blocksIn(model, 'planner')[0]!.verdict).toBeNull();
  });

  it('has the tool calls and each block that was stopped', async () => {
    const setup = await harness({ tasks: [task('T1')] });
    const good = setup.deps.runner;
    setup.deps.runner = {
      async *run(call, signal) {
        if (call.role === 'builder') {
          yield { type: 'tool_used', tool: 'Bash', summary: 'git push' };
          yield { type: 'tool_blocked', tool: 'Bash', summary: 'git push', reason: 'git push is blocked' };
          yield { type: 'message', text: 'I will not push.' };
        }
        yield* good.run(call, signal);
      },
    };
    const result = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
    const [builder] = blocksIn(buildModel(await readEvents(setup.store, result.runDir)), 'builder:T1');
    expect(builder!.tools).toEqual([{ tool: 'Bash', summary: 'git push' }]);
    expect(builder!.problems).toEqual(['Blocked Bash: git push is blocked']);
    expect(builder!.messages).toContain('I will not push.');
  });
});

describe('the task board (AC-37)', () => {
  it('has the seven columns, with each card\'s round count', () => {
    expect(model.board.map((c) => c.title)).toEqual([
      'Queued', 'Building', 'Testing', 'In review', 'Integrating', 'Done', 'Needs human',
    ]);
    expect(model.board.find((c) => c.title === 'Done')!.cards).toEqual([
      { id: 'T1', title: 'Tip', rounds: 3, skipped: false },
      { id: 'T2', title: 'Total', rounds: 1, skipped: false },
    ]);
  });

  it('puts a task where it is part way through', () => {
    const at = events.findIndex((e) => e.type === 'task_status' && e.payload.status === 'testing');
    const m = buildModel(events.slice(0, at + 1));
    expect(m.board.find((c) => c.title === 'Testing')!.cards.map((c) => c.id)).toContain(events[at]!.taskId);
  });
});

describe('the meters (AC-39, NFR-5)', () => {
  it('has the cost against the cap, tokens per agent, the times and the tasks done', () => {
    const m = model.meters;
    expect(m.costUsd).toBeGreaterThan(0);
    expect(m.capUsd).toBe(25);
    expect(m.tokens.find((t) => t.agent === 'builder:T1')).toMatchObject({ input: 300, output: 30 });
    expect(m.tasksDone).toBe(2);
    expect(m.tasksTotal).toBe(2);
    expect(m.startedAt).toBe(events[0]!.ts);
    expect(m.endedAt).toBe(events.at(-1)!.ts);
    expect(m).toMatchObject({ status: 'finished', outcome: 'completed', demo: false });
  });

  it('has no end time while the run is running', () => {
    expect(buildModel(events.slice(0, 5)).meters).toMatchObject({ status: 'running', endedAt: null, tasksTotal: 0 });
  });
});

describe('readable text', () => {
  it.each([
    ['D:\\Work Space\\repo', 'D:\\Work Space\\repo\\.relay\\worktrees\\T1\\src\\tip.js', 'src\\tip.js'],
    ['/home/op/repo', '/home/op/repo/.relay/worktrees/T-2/test/a.test.js', 'test/a.test.js'],
    ['/home/op/repo', '/home/op/repo/src/tip.js', 'src/tip.js'],
    ['/home/op/repo', 'npm test', 'npm test'],
    ['/home/op/repo', '/home/op/repository/x', '/home/op/repository/x'],
  ])('shows paths inside %s relative to it', (target, summary, shown) => {
    expect(shortPaths(summary, target)).toBe(shown);
  });

  it('gives small costs enough decimals to tell apart', () => {
    expect(money(0)).toBe('$0.00');
    expect(money(0.0035)).toBe('$0.0035');
    expect(money(0.5)).toBe('$0.50');
    expect(money(25)).toBe('$25.00');
  });
});
