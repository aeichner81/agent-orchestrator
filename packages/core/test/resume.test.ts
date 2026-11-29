// AC-6 at engine level: a run cut off after any event carries on without redoing finished work.
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  MemoryStore, parseEventLog, replay, resumeRun, startRun,
  type RelayEvent, type RunResult,
} from '../src/index.js';
import {
  changesRequested, harness, readEvents, run, testFails, type HarnessOptions,
} from './support/harness.js';
import { task } from './support/graphs.js';
import { ofType } from './support/timeline.js';
import { removeTempDirs } from './support/tmp.js';

afterAll(removeTempDirs);

const line = (event: RelayEvent) => `${JSON.stringify(event)}\n`;

/** Resumes a copy of a run that was killed after writing `log`. */
async function resumeFrom(options: HarnessOptions, log: string) {
  const setup = await harness(options);
  const runDir = join(setup.targetDir, '.relay', 'runs', 'run-1');
  await setup.store.writeText(join(runDir, 'events.jsonl'), log);
  const result = await resumeRun({ targetDir: setup.targetDir, runId: 'run-1' }, setup.deps);
  const events = await readEvents(setup.store, runDir);
  const snapshot = JSON.parse((await setup.store.readText(join(runDir, 'run.json'))) ?? '') as unknown;
  return { ...setup, result, events, snapshot };
}

/** What happened to each task, ignoring how the work of different tasks interleaved. */
function taskHistories(events: RelayEvent[]) {
  const histories: Record<string, string[]> = {};
  for (const e of events) {
    let entry: string | null = null;
    if (e.type === 'task_status') entry = e.payload.status;
    if (e.type === 'verdict') entry = `${e.payload.role} ${e.payload.verdict} ${e.payload.round}`;
    if (e.type === 'handoff') entry = `${e.payload.from} > ${e.payload.to}`;
    if (e.type === 'merge') entry = 'merge';
    if (e.type === 'agent_finished' && e.taskId) entry = `finished ${e.payload.callId}`;
    if (entry) (histories[e.taskId!] ??= []).push(entry);
  }
  return histories;
}

const answered = (events: RelayEvent[]) =>
  ofType(events, 'message').filter((e) => e.payload.kind === 'answer').length;
const passed = (events: RelayEvent[], gate: 'plan' | 'final') =>
  ofType(events, 'gate').some((e) => e.payload.gate === gate);

// checkEveryCut resumes a whole run once per event, which can pass Vitest's 5s default on CI.
const EVERY_CUT_TIMEOUT_MS = 30_000;

async function checkEveryCut(options: HarnessOptions) {
  const full = await run(options);
  const total = full.events.length;

  for (let cut = 1; cut < total; cut++) {
    const prefix = full.events.slice(0, cut);
    const resumed = await resumeFrom(options, prefix.map(line).join(''));
    const added = resumed.events.slice(cut);
    const at = `cut after event ${cut} (${prefix.at(-1)?.type})`;

    expect(resumed.result.outcome, at).toBe(full.result.outcome);
    expect(resumed.events.slice(0, cut), at).toEqual(prefix);
    // The same stages, verdicts and handoffs, each exactly once.
    expect(taskHistories(resumed.events), at).toEqual(taskHistories(full.events));
    // Finished calls are not started again.
    const finished = new Set(ofType(prefix, 'agent_finished').map((e) => e.payload.callId));
    for (const e of ofType(added, 'agent_started')) {
      expect(finished.has(e.payload.callId), `${at}: restarted ${e.payload.callId}`).toBe(false);
    }
    // Answered questions and passed gates are not asked again.
    const asked = (name: string) => resumed.operator.log.filter((entry) => entry === name).length;
    expect(asked('askQuestion'), at).toBe(answered(full.events) - answered(prefix));
    if (passed(prefix, 'plan')) expect(asked('reviewPlan'), at).toBe(0);
    if (passed(prefix, 'final')) expect(asked('reviewFinal'), at).toBe(0);
    expect(resumed.snapshot, at).toEqual(replay(resumed.events));
  }
  return full;
}

describe('AC-6: resume after any event', () => {
  const normal: HarnessOptions = {
    tasks: [task('T1'), task('T2'), task('T3', { dependsOn: ['T1'] }), task('T4')],
    questions: ['Currency?', 'Rounding?'],
    overrides: { 'reviewer:T2:1': changesRequested('Round to cents'), 'tester:T4:1': testFails() },
    costUsd: 0.1,
  };

  it('completes a run with questions, parallel tasks and rejections', async () => {
    const full = await checkEveryCut(normal);
    // The cuts include moments when two agents were part-way through their work.
    let running = 0;
    let peak = 0;
    for (const e of full.events) {
      if (e.type === 'agent_started') peak = Math.max(peak, ++running);
      if (e.type === 'agent_finished') running--;
    }
    expect(peak).toBe(2);
  }, EVERY_CUT_TIMEOUT_MS);

  it('completes a run with Needs human, a retry, a skip and a blocked task', async () => {
    const rejections = Object.fromEntries(
      [1, 2, 3, 4].map((n) => [`reviewer:T1:${n}`, changesRequested()]),
    );
    const full = await checkEveryCut({
      tasks: [task('T1'), task('T2', { dependsOn: ['T1'] })],
      config: { maxReviewRounds: 1 },
      overrides: rejections,
      operator: {
        resolveNeedsHuman: async ({ canRetry }) =>
          canRetry ? { action: 'retry', note: 'try again' } : { action: 'skip' },
      },
    });
    expect(ofType(full.events, 'gate').map((e) => e.payload.decision)).toEqual([
      'approve', 'retry', 'skip', 'approve',
    ]);
  }, EVERY_CUT_TIMEOUT_MS);

  it('passes the answers and the rejection feedback on after a resume', async () => {
    const full = await run(normal);
    const cut = full.events.findIndex(
      (e) => e.type === 'agent_started' && e.payload.callId === 'builder:T2:2',
    );
    const resumed = await resumeFrom(normal, full.events.slice(0, cut).map(line).join(''));
    const rebuild = resumed.runner.calls.find((c) => c.callId === 'builder:T2:2');
    expect(rebuild?.input.feedback.join()).toContain('Round to cents');
    expect(rebuild?.input.answers).toHaveLength(2);
  });

  it('ignores an unfinished last line', async () => {
    const full = await run(normal);
    const half = line(full.events[12]!).slice(0, 30);
    const resumed = await resumeFrom(normal, full.events.slice(0, 12).map(line).join('') + half);
    expect(resumed.result.outcome).toBe('completed');
    expect(resumed.events[12]?.type).toBe('run_resumed');
  });

  it('finishes a run that was killed right after the operator chose stop', async () => {
    const options: HarnessOptions = {
      tasks: [task('T1')],
      config: { maxReviewRounds: 0 },
      overrides: { 'reviewer:T1:1': changesRequested() },
      operator: { resolveNeedsHuman: async () => ({ action: 'stop' }) },
    };
    const full = await run(options);
    const resumed = await resumeFrom(options, full.events.slice(0, -1).map(line).join(''));
    expect(resumed.result.outcome).toBe('stopped');
    expect(resumed.runner.calls).toEqual([]);
  });

  it('changes nothing when the run has already finished', async () => {
    const full = await run(normal);
    const resumed = await resumeFrom(normal, full.events.map(line).join(''));
    expect(resumed.events).toEqual(full.events);
    expect(resumed.result.outcome).toBe('completed');
    expect(resumed.runner.calls).toEqual([]);
  });

  it('stays paused, starting nothing, while the budget is still used up', async () => {
    const options: HarnessOptions = {
      tasks: [task('T1')], costUsd: 1, config: { budget: { maxUsdPerRun: 3 } },
    };
    const full = await run(options);
    const resumed = await resumeFrom(options, full.events.map(line).join(''));
    expect(resumed.result.outcome).toBe('paused');
    expect(resumed.runner.calls).toEqual([]);
    expect(resumed.events.slice(full.events.length).map((e) => e.type)).toEqual([
      'run_resumed', 'run_paused',
    ]);
  });

  it('can be resumed after the operator prompt itself failed, for example on Ctrl+C', async () => {
    const setup = await harness({
      tasks: [task('T1')],
      operator: { reviewPlan: async () => Promise.reject(new Error('interrupted')) },
    });
    await expect(
      startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps),
    ).rejects.toThrow('interrupted');
    const runDir = join(setup.targetDir, '.relay', 'runs', 'run-1');
    const log = (await setup.store.readText(join(runDir, 'events.jsonl')))!;
    expect(parseEventLog(log).events.at(-1)?.type).toBe('plan_accepted');
    const resumed: { result: RunResult } = await resumeFrom({ tasks: [task('T1')] }, log);
    expect(resumed.result.outcome).toBe('completed');
  });

  it('fails clearly for a run that does not exist', async () => {
    const setup = await harness({ tasks: [task('T1')], store: new MemoryStore() });
    await expect(
      resumeRun({ targetDir: setup.targetDir, runId: 'nope' }, setup.deps),
    ).rejects.toThrow(/no events/i);
  });
});
