// AC-2, AC-12 (retries), AC-13 (plan files, reload) and AC-14 (reject).
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MemoryStore, startRun, type Operator, type PlanView } from '../src/index.js';
import { harness, planResult, run, SPEC } from './support/harness.js';
import { graphOf, task } from './support/graphs.js';
import { ofType, startedAgents } from './support/timeline.js';
import { put, removeTempDirs, tempDir } from './support/tmp.js';

afterAll(removeTempDirs);

const good = [task('T1')];
const cyclic = planResult([task('T1', { dependsOn: ['T2'] }), task('T2', { dependsOn: ['T1'] })]);
const uncovered = planResult([task('T1', { acceptanceCriteria: ['AC-1'] })]);
const tooLarge = planResult([task('T1', { size: 'L' })]);

const plannerCalls = (events: Parameters<typeof startedAgents>[0]) =>
  startedAgents(events).filter((agent) => agent === 'planner').length;

describe('Planner retries (AC-2, AC-12)', () => {
  it.each([
    ['a dependency cycle', cyclic, /dependency cycle/i],
    ['an uncovered criterion', uncovered, /not covered by any task: AC-2/i],
    ['a task sized L', tooLarge, /sized L/],
    ['output that is not a graph', { kind: 'plan' as const, graph: 'sorry', planMarkdown: '' }, /schema/i],
    ['no graph at all', { kind: 'plan' as const, planMarkdown: '' }, /schema/i],
  ])('rejects %s with a clear error and retries with it', async (_name, bad, message) => {
    const { result, events, runner } = await run({ tasks: good, plans: [bad, planResult(good)] });
    expect(result.outcome).toBe('completed');
    const [error] = ofType(events, 'error');
    expect(error?.payload).toMatchObject({ kind: 'plan_invalid', source: 'planner' });
    expect(error?.payload.errors.join('\n')).toMatch(message);

    const [first, second] = runner.calls.filter((c) => c.role === 'planner');
    expect(first?.input.planErrors).toEqual([]);
    expect(second?.input.planErrors.join('\n')).toMatch(message);
    expect(second?.prompt).toMatch(message);
  });

  it('stops before Gate 1 after 2 retries and shows the errors (D9)', async () => {
    const { result, events, operator, file } = await run({
      tasks: good,
      plans: [cyclic, uncovered, tooLarge, planResult(good)],
    });
    expect(result.outcome).toBe('plan_invalid');
    expect(plannerCalls(events)).toBe(3);
    expect(result.state.message).toMatch(/sized L/);
    expect(ofType(events, 'gate')).toEqual([]);
    expect(operator.log).not.toContain('reviewPlan');
    expect(startedAgents(events).some((a) => a.startsWith('builder'))).toBe(false);
    expect(await file('.relay/plan/tasks.json')).toBeNull();
    expect(events.at(-1)?.type).toBe('run_finished');
  });
});

describe('Gate 1 (AC-13)', () => {
  it('writes PLAN.md and tasks.json, then shows the plan before any task starts', async () => {
    let seen: PlanView | undefined;
    const store = new MemoryStore();
    let filesAtGate: string[] = [];
    const { file, targetDir } = await run({
      tasks: good,
      store,
      operator: {
        reviewPlan: async (view) => {
          seen = view;
          filesAtGate = [...store.files.keys()];
          return 'approve';
        },
      },
    });
    expect(await file('.relay/plan/PLAN.md')).toBe('# Plan\n');
    expect(JSON.parse((await file('.relay/plan/tasks.json')) ?? '')).toEqual(graphOf(...good));
    expect(seen).toMatchObject({ graph: graphOf(...good), planMarkdown: '# Plan\n', errors: [] });
    expect(seen?.planDir).toBe(join(targetDir, '.relay', 'plan'));
    expect(filesAtGate.some((path) => path.endsWith('/.relay/plan/tasks.json'))).toBe(true);
  });

  /** An operator who edits tasks.json at the gate, chooses reload, then approves. */
  const editing = (store: MemoryStore, edit: string, views: PlanView[]): Partial<Operator> => ({
    reviewPlan: async (view) => {
      views.push(view);
      if (views.length > 1) return 'approve';
      await store.writeText(join(view.planDir, 'tasks.json'), edit);
      return 'reload';
    },
  });

  it('on reload, validates the edited plan and uses it (D15)', async () => {
    const store = new MemoryStore();
    const views: PlanView[] = [];
    const edited = graphOf(task('T1'), task('T2', { dependsOn: ['T1'] }));
    // T2 is only scripted because the edit adds it.
    const { events, result } = await run({
      tasks: good,
      overrides: { 'builder:T2:1': { kind: 'build', summary: 'edited task' } },
      store,
      operator: editing(store, JSON.stringify(edited), views),
    });
    expect(result.outcome).toBe('completed');
    expect(views[1]?.graph).toEqual(edited);
    expect(ofType(events, 'plan_accepted').map((e) => e.payload.source)).toEqual(['planner', 'reload']);
    expect(ofType(events, 'gate').map((e) => e.payload.decision)).toEqual(['reload', 'approve', 'approve']);
    expect(startedAgents(events)).toContain('builder:T2');
    expect(plannerCalls(events)).toBe(1);
  });

  it.each([
    ['breaks a rule', JSON.stringify(graphOf(task('T1', { size: 'L' }))), /sized L/],
    ['is not JSON', '{ oops', /not valid JSON/],
  ])('stays at the gate when the edit %s, using no Planner retry', async (_name, edit, message) => {
    const store = new MemoryStore();
    const views: PlanView[] = [];
    const { events, result, file } = await run({ tasks: good, store, operator: editing(store, edit, views) });
    expect(views[1]?.errors.join('\n')).toMatch(message);
    expect(views[1]?.graph).toEqual(graphOf(...good));
    const [error] = ofType(events, 'error');
    expect(error?.payload).toMatchObject({ kind: 'plan_invalid', source: 'reload' });
    expect(plannerCalls(events)).toBe(1);
    expect(result.outcome).toBe('completed');
    // The operator's edit is left alone for them to fix.
    expect(await file('.relay/plan/tasks.json')).toBe(edit);
  });

  it('AC-14: reject records a gate event, starts no Builder and ends the run', async () => {
    const { events, result } = await run({ tasks: good, operator: { reviewPlan: async () => 'reject' } });
    expect(result.outcome).toBe('rejected');
    expect(ofType(events, 'gate').map((e) => e.payload)).toMatchObject([{ gate: 'plan', decision: 'reject' }]);
    expect(startedAgents(events)).toEqual(['analyst', 'planner']);
    expect(ofType(events, 'task_status')).toEqual([]);
    expect(events.slice(-2).map((e) => e.type)).toEqual(['gate', 'run_finished']);
  });

  it('with the gate off, records that and does not ask', async () => {
    const { events, operator, result } = await run({ tasks: good, config: { gates: { plan: false } } });
    expect(result.outcome).toBe('completed');
    expect(operator.log).not.toContain('reviewPlan');
    expect(ofType(events, 'gate')[0]?.payload).toMatchObject({ gate: 'plan', decision: 'off' });
  });
});

describe('starting a run', () => {
  it('fails before creating anything when the spec has no AC IDs (D18)', async () => {
    const setup = await harness({ tasks: good });
    await setup.store.writeText(setup.specPath, SPEC.replaceAll('AC-', 'Item '));
    await expect(
      startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps),
    ).rejects.toThrow(/no acceptance criteria/i);
    expect([...setup.store.files.keys()]).toHaveLength(1);
  });

  it('fails clearly when the spec file does not exist', async () => {
    const setup = await harness({ tasks: good });
    await expect(
      startRun({ specPath: join(tempDir(), 'nope.md'), targetDir: setup.targetDir }, setup.deps),
    ).rejects.toThrow(/spec not found/i);
  });

  it('records the run, its criteria and its merged config in the first event', async () => {
    const { events } = await run({ tasks: good, config: { maxParallel: 3 } });
    expect(events[0]).toMatchObject({
      type: 'run_started',
      payload: { runId: 'run-1', criteria: ['AC-1', 'AC-2'], config: { maxParallel: 3 } },
    });
  });

  it("gives each agent its definition, including the target's override (AC-30)", async () => {
    const setup = await harness({ tasks: good });
    put(
      setup.targetDir,
      '.relay/agents/reviewer.md',
      '---\nname: reviewer\nrole: reviewer\nmodel: opus\nallowedTools: [Read]\nmaxTurns: 5\nmaxBudgetUsd: 1\n---\nBe strict.\n',
    );
    await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
    const reviewer = setup.runner.calls.find((c) => c.role === 'reviewer');
    expect(reviewer?.definition).toMatchObject({ model: 'opus', systemPrompt: 'Be strict.' });
  });
});
