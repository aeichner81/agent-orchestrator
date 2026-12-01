// AC-24, NFR-2, D56: a cap pauses the run at a safe point, and the operator picks continue, raise or stop.
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CallLimitError, replay, resumeRun, startRun,
  type AgentCall, type BudgetDecision, type BudgetView, type Runner,
} from '../src/index.js';
import { harness, readEvents, tick, type HarnessOptions } from './support/harness.js';
import { task } from './support/graphs.js';
import { ofType, startedAgents } from './support/timeline.js';
import { removeTempDirs } from './support/tmp.js';

afterAll(removeTempDirs);

/** Runs the real FakeRunner, except that the chosen calls fail the way a hit call cap does. */
function capped(real: Runner, failure: (call: AgentCall) => Error | null): Runner {
  return {
    async *run(call, signal) {
      const error = failure(call);
      if (!error) {
        yield* real.run(call, signal);
        return;
      }
      yield { type: 'cost_update', costUsd: 0.5, inputTokens: 5, outputTokens: 1 };
      await tick();
      throw error;
    },
  };
}

interface Setup {
  options: HarnessOptions;
  decisions: BudgetDecision[];
  failure?: (call: AgentCall) => Error | null;
  /** Leave the operator unable to answer budget questions. */
  noPrompt?: boolean;
}

async function runWith({ options, decisions, failure, noPrompt }: Setup) {
  const asked: BudgetView[] = [];
  const setup = await harness(options);
  const good = setup.deps.runner;
  if (failure) setup.deps.runner = capped(good, failure);
  const operator = setup.deps.operator;
  if (!noPrompt) {
    operator.resolveBudget = async (view) => {
      asked.push(view);
      const next = decisions.shift();
      if (!next) throw new Error('asked more often than expected');
      return next;
    };
  }
  const result = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
  const events = await readEvents(setup.store, result.runDir);
  return { ...setup, good, asked, result, events, operator };
}

const runCap: HarnessOptions = {
  tasks: [task('T1'), task('T2', { dependsOn: ['T1'] })],
  costUsd: 1,
  config: { budget: { maxUsdPerRun: 2 } },
};
const one: HarnessOptions = { tasks: [task('T1')] };
/** The first Builder call fails once. A call that is run again after a pause then works. */
const firstBuilder = (error: Error) => {
  let failed = false;
  return (call: AgentCall) => {
    if (call.callId !== 'builder:T1:1' || failed) return null;
    failed = true;
    return error;
  };
};

describe('the run cap', () => {
  it('asks the operator, who cannot simply continue because the cap is still reached', async () => {
    const { asked, result } = await runWith({ options: runCap, decisions: [{ action: 'stop' }] });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ cap: 'run', limit: 2, canContinue: false });
    expect(asked[0]!.spentUsd).toBeGreaterThanOrEqual(2);
    expect(asked[0]!.reason).toMatch(/cap of \$2\.00/);
    expect(result.outcome).toBe('stopped');
  });

  it('carries on when the operator raises it, and keeps the new cap in the log (AC-24)', async () => {
    const { result, events, asked } = await runWith({ options: runCap, decisions: [{ action: 'raise', usd: 50 }] });
    expect(asked).toHaveLength(1);
    expect(result.outcome).toBe('completed');
    expect(result.state.config.budget.maxUsdPerRun).toBe(50);
    expect(ofType(events, 'run_resumed')).toEqual([
      expect.objectContaining({ payload: { raise: { runUsd: 50 } } }),
    ]);
    expect(Object.values(result.state.tasks).map((t) => t.status)).toEqual(['done', 'done']);
  });

  it('notes what the operator chose', async () => {
    const { events } = await runWith({ options: runCap, decisions: [{ action: 'raise', usd: 50 }] });
    const note = ofType(events, 'message').find((e) => /raised the run cap to \$50\.00/i.test(e.payload.text));
    expect(note).toBeDefined();
    const resumed = events.findIndex((e) => e.type === 'run_resumed');
    expect(events.indexOf(note!)).toBeLessThan(resumed);
  });

  it('ends the run as stopped, with the reason', async () => {
    const { result, events } = await runWith({ options: runCap, decisions: [{ action: 'stop' }] });
    expect(result.state.message).toMatch(/stopped.*budget/i);
    expect(ofType(events, 'run_finished')).toHaveLength(1);
    expect(ofType(events, 'run_resumed')).toEqual([]);
  });

  it('asks again if the new cap is still reached', async () => {
    const { asked, result } = await runWith({
      options: runCap, decisions: [{ action: 'raise', usd: 2.5 }, { action: 'raise', usd: 50 }],
    });
    expect(asked).toHaveLength(2);
    expect(result.outcome).toBe('completed');
  });

  it('refuses a raise that is not above what is already spent, and a continue', async () => {
    await expect(runWith({ options: runCap, decisions: [{ action: 'raise', usd: 1 }] }))
      .rejects.toThrow(/above/i);
    await expect(runWith({ options: runCap, decisions: [{ action: 'continue' }] }))
      .rejects.toThrow(/continue/i);
  });

  it('stays paused when the operator cannot be asked (the old behaviour)', async () => {
    const { result, events } = await runWith({ options: runCap, decisions: [], noPrompt: true });
    expect(result.outcome).toBe('paused');
    expect(events.at(-1)).toMatchObject({ type: 'run_paused', payload: { kind: 'budget', cap: 'run' } });
  });

  it('keeps run.json equal to a rebuild from the events', async () => {
    const { store, result, events } = await runWith({ options: runCap, decisions: [{ action: 'raise', usd: 50 }] });
    const saved = JSON.parse((await store.readText(join(result.runDir, 'run.json')))!) as unknown;
    expect(saved).toEqual(replay(events));
  });
});

describe('a call cap', () => {
  const usd = () => new CallLimitError('claude reported an error: the budget of $3.00 was reached', 'call_usd');
  const turns = () => new CallLimitError('claude reported an error: the limit of 40 turns was reached', 'call_turns');

  it.each([
    ['dollars', usd, 'call_usd'],
    ['turns', turns, 'call_turns'],
  ] as const)('pauses the run, as a budget pause, when a call runs out of %s', async (_name, make, cap) => {
    const { result, events } = await runWith({
      options: one, decisions: [], failure: firstBuilder(make()), noPrompt: true,
    });
    expect(result.outcome).toBe('paused');
    expect(events.at(-1)).toMatchObject({ type: 'run_paused', payload: { kind: 'budget', cap, capUsd: null } });
    expect(events.at(-2)).toMatchObject({ type: 'error', payload: { kind: 'agent_failed' } });
  });

  it('keeps the cost of the call that ran out', async () => {
    const { result } = await runWith({ options: one, decisions: [], failure: firstBuilder(usd()), noPrompt: true });
    expect(result.state.cost.byAgent['builder:T1']?.usd).toBeCloseTo(0.5);
  });

  it('lets the operator continue, which runs the same call again', async () => {
    const { result, asked, events } = await runWith({
      options: one, decisions: [{ action: 'continue' }], failure: firstBuilder(usd()),
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ cap: 'call_usd', canContinue: true });
    expect(result.outcome).toBe('completed');
    expect(startedAgents(events).filter((a) => a === 'builder:T1')).toHaveLength(2);
    expect(ofType(events, 'run_resumed')).toEqual([expect.objectContaining({ payload: {} })]);
  });

  it('applies a raised dollar cap to every later call', async () => {
    const { result, runner, events } = await runWith({
      options: one, decisions: [{ action: 'raise', usd: 9 }], failure: firstBuilder(usd()),
    });
    expect(result.outcome).toBe('completed');
    expect(ofType(events, 'run_resumed')[0]!.payload).toEqual({ raise: { callUsd: 9 } });
    const calls = runner.calls;
    expect(calls.filter((c) => c.role === 'analyst')[0]!.definition.maxBudgetUsd).toBe(3);
    for (const call of calls.filter((c) => c.role !== 'analyst' && c.role !== 'planner')) {
      expect(call.definition.maxBudgetUsd, call.callId).toBe(9);
      expect(call.limits.maxUsdPerCall, call.callId).toBe(9);
    }
  });

  it('applies a raised turn cap to every later call', async () => {
    const { runner, events } = await runWith({
      options: one, decisions: [{ action: 'raise', turns: 90 }], failure: firstBuilder(turns()),
    });
    expect(ofType(events, 'run_resumed')[0]!.payload).toEqual({ raise: { callTurns: 90 } });
    const builder = runner.calls.filter((c) => c.role === 'builder').at(-1)!;
    expect(builder.definition.maxTurns).toBe(90);
    expect(builder.limits.maxTurnsPerCall).toBe(90);
  });

  it('refuses a raise that gives no more room, or the wrong kind of cap', async () => {
    await expect(runWith({ options: one, decisions: [{ action: 'raise', usd: 1 }], failure: firstBuilder(usd()) }))
      .rejects.toThrow(/above/i);
    await expect(runWith({ options: one, decisions: [{ action: 'raise', turns: 90 }], failure: firstBuilder(usd()) }))
      .rejects.toThrow(/dollar/i);
  });

  it('stops the run when the operator says so', async () => {
    const { result } = await runWith({
      options: one, decisions: [{ action: 'stop' }], failure: firstBuilder(usd()),
    });
    expect(result.outcome).toBe('stopped');
  });
});

describe('a failure that is not a cap', () => {
  it('still pauses without asking about the budget', async () => {
    const { result, asked } = await runWith({
      options: one, decisions: [], failure: firstBuilder(new Error('boom')),
    });
    expect(result.outcome).toBe('paused');
    expect(asked).toEqual([]);
  });
});

describe('resuming a run that paused on a cap', () => {
  it('asks the same question before anything runs again', async () => {
    const first = await runWith({ options: runCap, decisions: [], noPrompt: true });
    expect(first.result.outcome).toBe('paused');
    const asked: BudgetView[] = [];
    first.deps.operator.resolveBudget = async (view) => {
      asked.push(view);
      return { action: 'raise', usd: 50 };
    };
    const resumed = await resumeRun({ targetDir: first.targetDir, runId: 'run-1' }, first.deps);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ cap: 'run', limit: 2 });
    expect(resumed.outcome).toBe('completed');
    const events = await readEvents(first.store, resumed.runDir);
    expect(ofType(events, 'run_resumed')).toHaveLength(1);
    expect(ofType(events, 'run_resumed')[0]!.payload).toEqual({ raise: { runUsd: 50 } });
  });

  it('can be stopped instead', async () => {
    const first = await runWith({ options: runCap, decisions: [], noPrompt: true });
    first.deps.operator.resolveBudget = async () => ({ action: 'stop' });
    const resumed = await resumeRun({ targetDir: first.targetDir, runId: 'run-1' }, first.deps);
    expect(resumed.outcome).toBe('stopped');
    expect(ofType(await readEvents(first.store, resumed.runDir), 'run_resumed')).toEqual([]);
  });

  it('resumes a run that failed for another reason without asking about the budget', async () => {
    const first = await runWith({ options: one, decisions: [], failure: firstBuilder(new Error('boom')) });
    let asked = 0;
    first.deps.operator.resolveBudget = async () => {
      asked++;
      return { action: 'stop' };
    };
    first.deps.runner = first.good;
    const resumed = await resumeRun({ targetDir: first.targetDir, runId: 'run-1' }, first.deps);
    expect(asked).toBe(0);
    expect(resumed.outcome).toBe('completed');
  });
});
