// Windows editors can save files with a byte-order mark. Relay must still read them (NFR-8).
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadAgents, loadConfig, MemoryStore, type PlanView } from '../src/index.js';
import { run } from './support/harness.js';
import { graphOf, task } from './support/graphs.js';
import { put, removeTempDirs, REPO_ROOT, tempDir } from './support/tmp.js';

afterAll(removeTempDirs);

const BOM = String.fromCharCode(0xfeff);

describe('files that start with a byte-order mark', () => {
  it('reads relay.config.json', () => {
    const target = tempDir();
    put(target, 'relay.config.json', `${BOM}{ "maxParallel": 3 }`);
    expect(loadConfig({ relayRoot: REPO_ROOT, targetDir: target }).maxParallel).toBe(3);
  });

  it('reads an agent definition', () => {
    const target = tempDir();
    const definition = '---\nname: extra\nrole: extra\nmodel: haiku\nallowedTools: [Read]\nmaxTurns: 1\nmaxBudgetUsd: 1\n---\nPrompt.\n';
    put(target, '.relay/agents/extra.md', BOM + definition);
    expect(loadAgents({ relayRoot: REPO_ROOT, targetDir: target }).extra?.model).toBe('haiku');
  });

  it('reloads an edited tasks.json', async () => {
    const store = new MemoryStore();
    const views: PlanView[] = [];
    const { events } = await run({
      tasks: [task('T1')],
      store,
      operator: {
        reviewPlan: async (view) => {
          views.push(view);
          if (views.length > 1) return 'approve';
          await store.writeText(join(view.planDir, 'tasks.json'), BOM + JSON.stringify(graphOf(task('T1'))));
          return 'reload';
        },
      },
    });
    expect(views[1]?.errors).toEqual([]);
    expect(events.filter((e) => e.type === 'plan_accepted')).toHaveLength(2);
  });
});
