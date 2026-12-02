// AC-4, AC-17, AC-18, decisions D10, D11, D19, D20, D24 and the stage order from AC-31.
import { afterAll, describe, expect, it } from 'vitest';
import type { FinalSummary, NeedsHumanView } from '../src/index.js';
import { changesRequested, run, testFails, tick, type Overrides } from './support/harness.js';
import { task } from './support/graphs.js';
import {
  doneIndex, finalStatus, ofType, peakTasksInProgress, startedAgents,
} from './support/timeline.js';
import { removeTempDirs } from './support/tmp.js';

afterAll(removeTempDirs);

const one = [task('T1')];
const rejectedForever = (taskId: string): Overrides =>
  Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`reviewer:${taskId}:${n}`, changesRequested()]));
const rejectedThrice = (taskId: string): Overrides =>
  Object.fromEntries([1, 2, 3].map((n) => [`reviewer:${taskId}:${n}`, changesRequested()]));

const verdicts = (events: Parameters<typeof ofType>[0]) =>
  ofType(events, 'verdict').map((e) => `${e.payload.role} ${e.payload.verdict} ${e.payload.round}`);

describe('the happy path', () => {
  it('goes through the stages in order, with a handoff between each', async () => {
    const { events } = await run({ tasks: one });
    expect(ofType(events, 'task_status').map((e) => e.payload.status)).toEqual([
      'building', 'testing', 'in_review', 'integrating', 'done',
    ]);
    expect(ofType(events, 'handoff').map((e) => `${e.payload.from} > ${e.payload.to}`)).toEqual([
      'builder:T1 > tester:T1', 'tester:T1 > reviewer:T1', 'reviewer:T1 > integrator:T1',
    ]);
    expect(ofType(events, 'merge').map((e) => e.payload)).toMatchObject([
      { branch: 'relay/task-T1', into: 'relay/integration' },
    ]);
  });
});

describe('AC-17: a Tester failure', () => {
  it('is recorded as a verdict and a handoff, and reaches the next Builder call', async () => {
    const { events, runner } = await run({
      tasks: one,
      overrides: { 'tester:T1:1': testFails('tip(100, 15) returned 14') },
    });
    expect(verdicts(events)).toEqual(['tester fail 1', 'tester pass 2', 'reviewer approve 2']);
    expect(ofType(events, 'verdict')[0]?.payload.details).toEqual(['tip(100, 15) returned 14']);
    expect(ofType(events, 'handoff').find((e) => e.payload.rejection)?.payload).toMatchObject({
      from: 'tester:T1', to: 'builder:T1', details: ['tip(100, 15) returned 14'],
    });
    const builds = runner.calls.filter((c) => c.role === 'builder');
    expect(builds.map((c) => c.attempt)).toEqual([1, 2]);
    expect(builds[0]?.input.feedback).toEqual([]);
    expect(builds[1]?.input.feedback.join()).toContain('tip(100, 15) returned 14');
    expect(builds[1]?.prompt).toContain('tip(100, 15) returned 14');
    expect(finalStatus(events, 'T1')).toBe('done');
  });
});

describe('AC-18: Request changes', () => {
  it('sends the numbered points back to the Builder and records them in the verdict', async () => {
    const points = ['Handle a bill of 0', 'Round to cents'];
    const { events, runner } = await run({
      tasks: one,
      overrides: { 'reviewer:T1:1': changesRequested(...points) },
    });
    expect(ofType(events, 'verdict')[1]?.payload).toMatchObject({
      role: 'reviewer', verdict: 'request_changes', details: points,
    });
    const rebuild = runner.calls.filter((c) => c.role === 'builder')[1];
    expect(rebuild?.prompt).toContain('1. Handle a bill of 0\n2. Round to cents');
    expect(finalStatus(events, 'T1')).toBe('done');
  });
});

describe('AC-4: the rejection limit', () => {
  it('allows two rejections with maxReviewRounds 2', async () => {
    const { events } = await run({
      tasks: one,
      overrides: { 'reviewer:T1:1': changesRequested(), 'reviewer:T1:2': changesRequested() },
    });
    expect(finalStatus(events, 'T1')).toBe('done');
  });

  it('moves the task to Needs human on the third, and the run continues', async () => {
    const { events, result, runner } = await run({
      tasks: [task('T1'), task('T2'), task('T3')],
      config: { maxParallel: 1 },
      overrides: rejectedForever('T1'),
    });
    expect(finalStatus(events, 'T1')).toBe('needs_human');
    expect(finalStatus(events, 'T2')).toBe('done');
    expect(finalStatus(events, 'T3')).toBe('done');
    expect(runner.calls.filter((c) => c.role === 'builder' && c.taskId === 'T1')).toHaveLength(3);
    expect(ofType(events, 'handoff').filter((e) => e.taskId === 'T1').at(-1)?.payload).toMatchObject({
      to: 'operator', rejection: true,
    });
    expect(result.outcome).toBe('completed');
  });

  it('shares one counter between Tester failures and Reviewer rejections (D19)', async () => {
    const { events } = await run({
      tasks: one,
      overrides: {
        'tester:T1:1': testFails(),
        'reviewer:T1:1': changesRequested(),
        'tester:T1:3': testFails(),
      },
    });
    expect(finalStatus(events, 'T1')).toBe('needs_human');
    expect(verdicts(events).at(-1)).toBe('tester fail 3');
  });

  it('follows the configured limit', async () => {
    const { events } = await run({ tasks: one, config: { maxReviewRounds: 0 }, overrides: rejectedThrice('T1') });
    expect(verdicts(events)).toEqual(['tester pass 1', 'reviewer request_changes 1']);
    expect(finalStatus(events, 'T1')).toBe('needs_human');
  });

  it('keeps other tasks running while the operator has not answered (D20)', async () => {
    let doneWhileWaiting: string[] = [];
    let answer: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => (answer = resolve));
    let finished = 0;
    const { events } = await run({
      tasks: [task('T1'), task('T2'), task('T3'), task('T4')],
      overrides: rejectedThrice('T1'),
      hold: async (call) => {
        await tick();
        // Once the last other task is integrating, let the operator answer.
        if (call.role === 'integrator' && ++finished === 3) {
          await tick();
          answer?.();
        }
      },
      operator: {
        resolveNeedsHuman: async () => {
          await waiting;
          doneWhileWaiting = ['T2', 'T3', 'T4'];
          return { action: 'skip' };
        },
      },
    });
    expect(doneWhileWaiting).toHaveLength(3);
    const skip = events.findIndex((e) => e.type === 'gate' && e.payload.decision === 'skip');
    for (const id of ['T2', 'T3']) expect(doneIndex(events, id)).toBeLessThan(skip);
  });
});

describe('Needs human options (D10, D20)', () => {
  it('retry sends the note to the Builder, resets the count once, and is then withdrawn', async () => {
    const views: NeedsHumanView[] = [];
    const { events, runner } = await run({
      tasks: one,
      overrides: rejectedForever('T1'),
      operator: {
        resolveNeedsHuman: async (view) => {
          views.push(view);
          return view.canRetry ? { action: 'retry', note: 'Use integer cents' } : { action: 'skip' };
        },
      },
    });
    expect(views.map((v) => v.canRetry)).toEqual([true, false]);
    expect(views[0]?.history).toHaveLength(3);
    expect(views[1]?.history).toHaveLength(6);
    const builds = runner.calls.filter((c) => c.role === 'builder');
    expect(builds).toHaveLength(6);
    expect(builds[3]?.input.feedback.join('\n')).toContain('Use integer cents');
    expect(builds[3]?.input.feedback.join('\n')).toContain('Reviewer requested changes');
    expect(ofType(events, 'task_status').map((e) => e.payload.status)).toContain('queued');
  });

  it('retry waits for a free slot', async () => {
    const { events } = await run({
      tasks: [task('T1'), task('T2'), task('T3'), task('T4')],
      overrides: rejectedThrice('T1'),
      operator: { resolveNeedsHuman: async () => ({ action: 'retry', note: 'again' }) },
    });
    expect(peakTasksInProgress(events)).toBe(2);
    expect(finalStatus(events, 'T1')).toBe('done');
  });

  it('refuses a second retry even if the operator asks for one', async () => {
    const run2 = run({
      tasks: one,
      overrides: rejectedForever('T1'),
      operator: { resolveNeedsHuman: async () => ({ action: 'retry', note: 'again' }) },
    });
    await expect(run2).rejects.toThrow(/retry is not available/i);
  });

  it('stop ends the run, aborting agents that are still working', async () => {
    const { events, result, operator } = await run({
      tasks: [task('T1'), task('T2')],
      config: { maxReviewRounds: 0 },
      overrides: { 'reviewer:T1:1': changesRequested() },
      hold: async (call) => {
        // T2's Builder never finishes on its own.
        if (call.taskId === 'T2') await new Promise<void>(() => {});
        await tick();
      },
      operator: { resolveNeedsHuman: async () => ({ action: 'stop' }) },
    });
    expect(result.outcome).toBe('stopped');
    expect(events.slice(-2).map((e) => e.type)).toEqual(['gate', 'run_finished']);
    expect(finalStatus(events, 'T2')).toBe('building');
    expect(operator.log).not.toContain('reviewFinal');
  });
});

describe('Gate 2 and blocked tasks (D11)', () => {
  const chain = [
    task('T1'),
    task('T2', { dependsOn: ['T1'] }),
    task('T3', { dependsOn: ['T2'] }),
    task('T4'),
  ];

  it('leaves dependents of a Needs-human task unstarted and lists them', async () => {
    let summary: FinalSummary | undefined;
    const { events } = await run({
      tasks: chain,
      overrides: rejectedThrice('T1'),
      operator: {
        reviewFinal: async (view) => {
          summary = view;
          return 'approve';
        },
      },
    });
    expect(summary?.needsHuman).toEqual(['T1']);
    expect(summary?.blocked).toEqual(['T2', 'T3']);
    expect(summary?.tasks.map((t) => [t.id, t.status, t.rounds])).toEqual([
      ['T1', 'needs_human', 4], ['T2', 'queued', 1], ['T3', 'queued', 1], ['T4', 'done', 1],
    ]);
    expect(startedAgents(events).some((a) => /:T[23]$/.test(a))).toBe(false);
    expect(ofType(events, 'gate').at(-1)?.payload).toMatchObject({
      gate: 'final', needsHuman: ['T1'], blocked: ['T2', 'T3'],
    });
  });

  it.each([
    ['approve', 'approve'],
    ['reject', 'reject'],
  ] as const)('records %s and merges nothing into the main branch (D24)', async (decision, recorded) => {
    const { events, result } = await run({ tasks: one, operator: { reviewFinal: async () => decision } });
    expect(ofType(events, 'gate').at(-1)?.payload).toMatchObject({ gate: 'final', decision: recorded });
    expect(ofType(events, 'merge').every((e) => e.payload.into === 'relay/integration')).toBe(true);
    expect(result.outcome).toBe('completed');
  });

  it('with the gate off, records that and does not ask', async () => {
    const { events, operator } = await run({ tasks: one, config: { gates: { final: false } } });
    expect(operator.log).not.toContain('reviewFinal');
    expect(ofType(events, 'gate').at(-1)?.payload).toMatchObject({ gate: 'final', decision: 'off' });
  });
});

describe('configured stage order (AC-31, D16)', () => {
  it.each([
    [['build', 'review', 'test', 'integrate'], ['builder', 'reviewer', 'tester', 'integrator']],
    [['build', 'review', 'integrate'], ['builder', 'reviewer', 'integrator']],
    [['build', 'integrate'], ['builder', 'integrator']],
  ])('follows %j', async (stageOrder, roles) => {
    const { events } = await run({ tasks: one, config: { stageOrder } });
    expect(startedAgents(events).slice(2)).toEqual(roles.map((r) => `${r}:T1`));
    expect(finalStatus(events, 'T1')).toBe('done');
  });
});

describe('failures', () => {
  it('sends a task back to its Builder if integration fails (AC-19)', async () => {
    const { events, result } = await run({
      tasks: one,
      overrides: { 'integrator:T1:1': { kind: 'integrate', merged: false, output: 'conflict' } },
    });
    expect(result.outcome).toBe('completed');
    const back = ofType(events, 'handoff').find((e) => e.payload.from === 'integrator:T1');
    expect(back?.payload).toMatchObject({ to: 'builder:T1', rejection: true, details: ['conflict'] });
    expect(ofType(events, 'merge')).toHaveLength(1);
  });

  it('records an error and pauses the run if an agent call fails (D32)', async () => {
    const { events, result } = await run({
      tasks: one,
      // A planner that never answers: there is no script entry for attempt 1.
      plans: [],
    });
    expect(result.outcome).toBe('paused');
    expect(ofType(events, 'error')[0]).toMatchObject({
      agent: 'planner', payload: { kind: 'agent_failed' },
    });
    expect(events.at(-1)?.type).toBe('run_paused');
  });
});
