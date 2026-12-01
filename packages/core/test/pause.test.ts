// AC-6, AC-27, NFR-6 (D32): a failed agent call pauses the run, and resume carries on.
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  replay, resumeRun, startRun, UsageLimitError,
  type AgentCall, type RelayEvent, type Runner,
} from '../src/index.js';
import { harness, readEvents, tick, type HarnessOptions } from './support/harness.js';
import { task } from './support/graphs.js';
import { ofType } from './support/timeline.js';
import { removeTempDirs } from './support/tmp.js';

afterAll(removeTempDirs);

type Failure = (call: AgentCall) => Error | null;

/** Runs the real FakeRunner, except for the calls that `failure` says should break. */
function breaking(real: Runner, failure: Failure, costUsd = 0): Runner {
  return {
    async *run(call, signal) {
      const error = failure(call);
      if (!error) {
        yield* real.run(call, signal);
        return;
      }
      if (costUsd > 0) yield { type: 'cost_update', costUsd, inputTokens: 5, outputTokens: 1 };
      await tick();
      throw error;
    },
  };
}

const only = (callId: string, error: Error = new Error('boom')): Failure =>
  (call) => (call.callId === callId ? error : null);

async function pausedRun(options: HarnessOptions, failure: Failure, costUsd = 0) {
  const setup = await harness(options);
  const good = setup.deps.runner;
  setup.deps.runner = breaking(good, failure, costUsd);
  const result = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
  const events = await readEvents(setup.store, result.runDir);
  const resume = async (runner: Runner = good) => {
    setup.deps.runner = runner;
    const resumed = await resumeRun({ targetDir: setup.targetDir, runId: 'run-1' }, setup.deps);
    const all = await readEvents(setup.store, resumed.runDir);
    const text = (name: string) => setup.store.readText(join(resumed.runDir, name));
    return { result: resumed, events: all, added: all.slice(events.length), text };
  };
  return { ...setup, good, result, events, resume };
}

const one: HarnessOptions = { tasks: [task('T1')] };
const startedIds = (events: RelayEvent[]) => ofType(events, 'agent_started').map((e) => e.payload.callId);

describe('a failed agent call pauses the run', () => {
  it.each(['analyst:1', 'planner:1', 'builder:T1:1', 'reviewer:T1:1'])('when %s fails', async (callId) => {
    const { events, result } = await pausedRun(one, only(callId));
    expect(result.outcome).toBe('paused');
    expect(result.state.status).toBe('paused');
    expect(result.state.outcome).toBeNull();
    expect(events.slice(-2).map((e) => e.type)).toEqual(['error', 'run_paused']);
    expect(events.at(-2)).toMatchObject({ payload: { kind: 'agent_failed' } });
    expect(events.at(-1)).toMatchObject({
      payload: { kind: 'agent_failed', reason: expect.stringContaining('boom'), capUsd: null },
    });
    expect(ofType(events, 'run_finished')).toEqual([]);
  });

  it('labels a usage limit as one (NFR-6)', async () => {
    const limit = new UsageLimitError('The usage limit was reached. It resets at 18:00.');
    const { events } = await pausedRun(one, only('builder:T1:1', limit));
    expect(events.at(-1)).toMatchObject({
      type: 'run_paused', payload: { kind: 'rate_limit', reason: expect.stringContaining('18:00') },
    });
  });

  it('keeps the cost the failed call reported (NFR-5)', async () => {
    const { result } = await pausedRun(one, only('builder:T1:1'), 0.25);
    expect(result.state.cost.byAgent['builder:T1']?.usd).toBeCloseTo(0.25);
    expect(result.state.cost.totalUsd).toBeCloseTo(0.25);
  });

  it('writes a report that says why it paused', async () => {
    const run = await pausedRun(one, only('builder:T1:1'));
    const report = await run.store.readText(join(run.result.runDir, 'REPORT.md'));
    expect(report).toMatch(/Outcome: paused/);
    expect(report).toMatch(/Detail: .*boom/);
  });

  it('keeps run.json equal to a rebuild from the events (AC-27)', async () => {
    const run = await pausedRun(one, only('builder:T1:1'));
    const saved = JSON.parse((await run.store.readText(join(run.result.runDir, 'run.json')))!) as unknown;
    expect(saved).toEqual(replay(run.events));
  });
});

describe('resuming after a failure (AC-6)', () => {
  it('runs the unfinished call again with the same ID, and nothing that had finished', async () => {
    const run = await pausedRun({ ...one, questions: ['Currency?'] }, only('builder:T1:1'));
    const { result, added } = await run.resume();
    expect(result.outcome).toBe('completed');
    expect(added[0]?.type).toBe('run_resumed');
    expect(startedIds(added)).toEqual(['builder:T1:1', 'tester:T1:1', 'reviewer:T1:1', 'integrator:T1:1']);
    expect(run.operator.log.filter((name) => name === 'askQuestion')).toHaveLength(1);
    expect(run.operator.log.filter((name) => name === 'reviewPlan')).toHaveLength(1);
  });

  it('clears the pause reason once the run carries on', async () => {
    const run = await pausedRun(one, only('builder:T1:1'));
    expect(run.result.state.message).toMatch(/boom/);
    const { result } = await run.resume();
    expect(result.state.message).toBeNull();
  });

  it('pauses again if the call fails again', async () => {
    const run = await pausedRun(one, only('builder:T1:1'));
    const { result, added } = await run.resume(breaking(run.good, only('builder:T1:1')));
    expect(result.outcome).toBe('paused');
    expect(added.map((e) => e.type)).toEqual(['run_resumed', 'agent_started', 'error', 'run_paused']);
  });

  it('stops the other agent safely, and runs both again', async () => {
    const parallel: HarnessOptions = {
      tasks: [task('T1'), task('T2')],
      // T2's Builder is still working when T1's Builder fails.
      hold: async (call) => {
        for (let i = 0; i < (call.callId === 'builder:T2:1' ? 20 : 1); i++) await tick();
      },
    };
    const run = await pausedRun(parallel, only('builder:T1:1'));
    expect(run.events.at(-1)?.type).toBe('run_paused');
    expect(ofType(run.events, 'agent_finished').map((e) => e.payload.callId)).not.toContain('builder:T2:1');

    const { result, added } = await run.resume();
    expect(result.outcome).toBe('completed');
    expect(startedIds(added)).toEqual(expect.arrayContaining(['builder:T1:1', 'builder:T2:1']));
    const finished = ofType(await readEvents(run.store, result.runDir), 'agent_finished').map((e) => e.payload.callId);
    expect(new Set(finished).size).toBe(finished.length);
  });

  it('finishes from a cut after any event of a run that paused and resumed', async () => {
    const run = await pausedRun(one, only('builder:T1:1'));
    const { events } = await run.resume();
    for (let cut = 1; cut < events.length; cut++) {
      const again = await harness(one);
      const runDir = join(again.targetDir, '.relay', 'runs', 'run-1');
      const log = events.slice(0, cut).map((e) => `${JSON.stringify(e)}\n`).join('');
      await again.store.writeText(join(runDir, 'events.jsonl'), log);
      const resumed = await resumeRun({ targetDir: again.targetDir, runId: 'run-1' }, again.deps);
      expect(resumed.outcome, `cut after event ${cut}`).toBe('completed');
      expect(resumed.state.tasks.T1?.status, `cut after event ${cut}`).toBe('done');
    }
  }, 30_000);
});
