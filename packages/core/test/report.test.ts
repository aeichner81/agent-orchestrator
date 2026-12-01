// AC-28 (basic) and NFR-5: REPORT.md is built from the events alone.
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildReport, DEFAULT_CONFIG, type RelayEvent } from '../src/index.js';
import { ev } from './support/events.js';
import { changesRequested, run, testFails } from './support/harness.js';
import { task } from './support/graphs.js';
import { removeTempDirs } from './support/tmp.js';

afterAll(removeTempDirs);

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, second)).toISOString();

function fixedEvents(): RelayEvent[] {
  const status = (taskId: string, s: 'building' | 'testing' | 'done', t: number) =>
    ev('task_status', { status: s }, 'engine', taskId, at(t));
  const cost = (agent: string, costUsd: number) =>
    ev('cost_update', { callId: 'c', role: 'builder', costUsd, inputTokens: 1000, outputTokens: 200 }, agent, null, at(3));
  return [
    ev('run_started', {
      runId: 'r-42', specPath: 'SPEC.md', targetDir: '/t', demo: false, criteria: ['AC-1'], config: DEFAULT_CONFIG,
      scope: 'all', cliVersion: null, agentSpecPath: '/t/spec.md', claudeMd: false,
    }, 'engine', null, at(0)),
    ev('plan_accepted', {
      graph: { tasks: [task('T1', { title: 'Add | split' }), task('T2', { title: 'Round' })] },
      planMarkdown: '', source: 'planner',
    }, 'engine', null, at(1)),
    status('T1', 'building', 2),
    status('T2', 'building', 2),
    cost('builder:T1', 0.5),
    cost('builder:T2', 1.25),
    cost('builder:T1', 0.25),
    ev('verdict', { callId: 'x', role: 'reviewer', verdict: 'request_changes', details: ['Round to cents', 'Name the constant'], round: 1 }, 'reviewer:T2', 'T2', at(4)),
    ev('handoff', { from: 'reviewer:T2', to: 'builder:T2', reason: 'changes requested', rejection: true, details: ['Round to cents', 'Name the constant'] }, 'engine', 'T2', at(5)),
    ev('verdict', { callId: 'y', role: 'tester', verdict: 'fail', details: ['expected 2.50\ngot 2.5'], round: 2 }, 'tester:T2', 'T2', at(6)),
    ev('handoff', { from: 'tester:T2', to: 'builder:T2', reason: 'tests failed', rejection: true, details: ['expected 2.50\ngot 2.5'] }, 'engine', 'T2', at(7)),
    ev('agent_finished', { callId: 'builder:T1:1', role: 'builder', result: { kind: 'build', summary: 'ok' } }, 'builder:T1', 'T1', at(8)),
    ev('handoff', { from: 'builder:T1', to: 'tester:T1', reason: 'build finished', rejection: false, details: [] }, 'engine', 'T1', at(8)),
    status('T1', 'done', 9),
    status('T2', 'done', 65),
    ev('run_finished', { outcome: 'completed', message: null }, 'engine', null, at(75)),
  ];
}

const section = (report: string, title: string) =>
  report.split(`## ${title}`)[1]?.split('\n## ')[0] ?? '';

describe('AC-28: the report', () => {
  let report = '';
  beforeAll(() => {
    report = buildReport(fixedEvents());
  });

  it('summarises the run', () => {
    expect(report).toContain('r-42');
    expect(report).toMatch(/Outcome: completed/);
    expect(report).toMatch(/Duration: 1m 15s/);
    expect(section(report, 'Tasks')).toMatch(/\| T2 \| Round \| done \| 3 \|/);
    expect(section(report, 'Tasks')).toContain('Add \\| split');
  });

  it('has a timeline in time order', () => {
    const timeline = section(report, 'Timeline');
    const positions = ['10:00:00', '10:00:04', '10:00:07', '10:01:15'].map((t) => timeline.indexOf(t));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('lists every handoff', () => {
    const handoffs = section(report, 'Handoffs');
    expect(handoffs).toContain('| builder:T1 | tester:T1 | build finished |');
    expect(handoffs).toContain('| reviewer:T2 | builder:T2 | changes requested |');
    expect(handoffs).toContain('| tester:T2 | builder:T2 | tests failed |');
  });

  it('gives every rejection with its reason', () => {
    const rejections = section(report, 'Rejections');
    expect(rejections).toMatch(/T2, round 1, by the reviewer/);
    expect(rejections).toContain('1. Round to cents');
    expect(rejections).toContain('2. Name the constant');
    expect(rejections).toMatch(/T2, round 2, by the tester/);
    expect(rejections).toContain('expected 2.50');
    expect(rejections).toContain('got 2.5');
  });

  it('shows cost per agent, labelled as an estimate (NFR-5)', () => {
    const cost = section(report, 'Cost per agent');
    expect(cost).toMatch(/estimated equivalent API cost/i);
    expect(cost).toContain('| builder:T1 | $0.75 | 2000 | 400 |');
    expect(cost).toContain('| builder:T2 | $1.25 | 1000 | 200 |');
    expect(cost).toMatch(/\*\*Total\*\* \| \*\*\$2\.00\*\*/);
    expect(cost).toContain('$25.00');
  });

  it('names the tasks that needed the most rounds', () => {
    expect(section(report, 'Lessons')).toMatch(/most rounds.*T2 \(Round\), 3 rounds/is);
  });

  it('says so when everything passed first time', () => {
    const events = fixedEvents().filter((e) => e.type !== 'verdict' && e.type !== 'handoff');
    expect(section(buildReport(events), 'Lessons')).toMatch(/every task passed first time/i);
    expect(section(buildReport(events), 'Rejections')).toMatch(/none/i);
  });
});

describe('the report is written when a run ends or pauses', () => {
  const reportOf = async (options: Parameters<typeof run>[0]) => {
    const { store, result } = await run(options);
    return (await store.readText(join(result.runDir, 'REPORT.md'))) ?? '';
  };

  it('after a completed run', async () => {
    const report = await reportOf({
      tasks: [task('T1')],
      overrides: { 'tester:T1:1': testFails('boom'), 'reviewer:T1:1': changesRequested('tidy') },
    });
    expect(report).toMatch(/Outcome: completed/);
    expect(report).toContain('boom');
    expect(report).toContain('1. tidy');
  });

  it('after a rejected plan', async () => {
    const report = await reportOf({ tasks: [task('T1')], operator: { reviewPlan: async () => 'reject' } });
    expect(report).toMatch(/Outcome: rejected/);
  });

  it('after a stop, naming the Needs-human and blocked tasks', async () => {
    const report = await reportOf({
      tasks: [task('T1'), task('T2', { dependsOn: ['T1'] })],
      config: { maxReviewRounds: 0 },
      overrides: { 'reviewer:T1:1': changesRequested() },
      operator: { resolveNeedsHuman: async () => ({ action: 'stop' }) },
    });
    expect(report).toMatch(/Outcome: stopped/);
    expect(section(report, 'Lessons')).toMatch(/needed a human: T1/i);
    expect(section(report, 'Lessons')).toMatch(/never finished: T2/i);
  });

  it('after a budget pause', async () => {
    const report = await reportOf({ tasks: [task('T1')], costUsd: 1, config: { budget: { maxUsdPerRun: 2 } } });
    expect(report).toMatch(/Outcome: paused/);
    expect(report).toMatch(/reached its cap of \$2\.00/);
  });
});

describe('a real run (AC-20 as amended, D50)', () => {
  const realEvents = (): RelayEvent[] =>
    fixedEvents().map((e) =>
      e.type === 'run_started' ? { ...e, payload: { ...e.payload, demo: false, integrate: 'skip' as const } } : e,
    );

  it('shows the merge command, and says Relay does not run it', () => {
    const report = buildReport(realEvents());
    expect(report).toMatch(/- Merge: `git merge relay\/integration` \(Relay never merges or pushes\)/);
  });

  it('has no merge line in a demo run', () => {
    expect(buildReport(fixedEvents())).not.toMatch(/git merge/);
  });

  it('gives each task\'s last test result', () => {
    const tests = section(buildReport(fixedEvents()), 'Last test result');
    expect(tests).toMatch(/T2: FAILED - expected 2\.50/);
    expect(tests).not.toMatch(/T1/);
  });

  it('shows a pass after a fail when the Builder fixed it', () => {
    const events = fixedEvents();
    events.splice(events.length - 1, 0,
      ev('verdict', { callId: 'z', role: 'tester', verdict: 'pass', details: ['all 5 pass'], round: 3 }, 'tester:T2', 'T2', at(70)));
    expect(section(buildReport(events), 'Last test result')).toMatch(/T2: passed - all 5 pass/);
  });

  it('says so when no task was tested', () => {
    const events = fixedEvents().filter(
      (e) => !(e.type === 'verdict' && e.payload.role === 'tester') && !(e.type === 'handoff' && e.payload.from.startsWith('tester')),
    );
    expect(section(buildReport(events), 'Last test result')).toMatch(/none/i);
  });
});
