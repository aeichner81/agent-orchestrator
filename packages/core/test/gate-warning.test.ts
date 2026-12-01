// AC-13 (D37): approving after editing tasks.json without reload warns once, then asks again.
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MemoryStore, startRun, type PlanView } from '../src/index.js';
import { harness, readEvents } from './support/harness.js';
import { task } from './support/graphs.js';
import { ofType } from './support/timeline.js';
import { removeTempDirs } from './support/tmp.js';

afterAll(removeTempDirs);

type Step = { edit?: (text: string) => string; decision: 'approve' | 'reload' | 'reject' };

async function atGate(steps: Step[]) {
  const views: PlanView[] = [];
  const store = new MemoryStore();
  const setup = await harness({
    tasks: [task('T1')],
    store,
    operator: {
      reviewPlan: async (view) => {
        views.push(view);
        const step = steps.shift();
        if (!step) throw new Error('asked more often than expected');
        if (step.edit) {
          const file = join(view.planDir, 'tasks.json');
          await store.writeText(file, step.edit((await store.readText(file))!));
        }
        return step.decision;
      },
    },
  });
  const result = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
  const events = await readEvents(setup.store, result.runDir);
  return { result, events, views };
}

const retitle = (text: string) => text.replace(/"title": "[^"]*"/, '"title": "Renamed"');
const notes = (events: Awaited<ReturnType<typeof atGate>>['events']) =>
  ofType(events, 'message').filter((e) => /tasks\.json/.test(e.payload.text) && e.payload.kind === 'note');

describe('approving an edited plan without reload', () => {
  it('warns, asks again, and a second approve uses the last valid plan', async () => {
    const { views, events, result } = await atGate([{ edit: retitle, decision: 'approve' }, { decision: 'approve' }]);
    expect(views.map((v) => v.unusedEdit)).toEqual([false, true]);
    expect(notes(events)).toHaveLength(1);
    expect(ofType(events, 'gate').filter((e) => e.payload.gate === 'plan')).toHaveLength(1);
    expect(result.state.tasks.T1?.title).not.toBe('Renamed');
    expect(result.outcome).toBe('completed');
  });

  it('lets the operator reload the edit instead', async () => {
    const { result } = await atGate([
      { edit: retitle, decision: 'approve' }, { decision: 'reload' }, { decision: 'approve' },
    ]);
    expect(result.state.tasks.T1?.title).toBe('Renamed');
  });

  it.each([
    ['is no longer JSON', () => '{ broken'],
    ['is emptied', () => ''],
  ])('warns when the file %s', async (_name, edit) => {
    const { views } = await atGate([{ edit, decision: 'approve' }, { decision: 'approve' }]);
    expect(views.map((v) => v.unusedEdit)).toEqual([false, true]);
  });

  it('warns again if the file changes after the warning', async () => {
    const { views } = await atGate([
      { edit: retitle, decision: 'approve' },
      { edit: (text) => text.replace('Renamed', 'Renamed again'), decision: 'approve' },
      { decision: 'approve' },
    ]);
    expect(views).toHaveLength(3);
  });

  it('does not warn about spacing or key order', async () => {
    const reorder = (text: string) => {
      const graph = JSON.parse(text) as { tasks: Array<Record<string, unknown>> };
      return JSON.stringify({ tasks: graph.tasks.map((t) => Object.fromEntries(Object.entries(t).reverse())) });
    };
    const { views } = await atGate([{ edit: reorder, decision: 'approve' }]);
    expect(views).toHaveLength(1);
  });

  it('does not warn about a reject', async () => {
    const { result, views } = await atGate([{ edit: retitle, decision: 'reject' }]);
    expect(views).toHaveLength(1);
    expect(result.outcome).toBe('rejected');
  });
});
