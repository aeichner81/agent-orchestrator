// AC-29, D67: the full transcript of every agent call, saved per agent per task.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ClaudeCodeRunner, DEFAULT_CONFIG, loadAgents, resumeRun, startRun,
  type AgentCall, type Runner,
} from '../src/index.js';
import { harness, readEvents } from './support/harness.js';
import { task } from './support/graphs.js';
import { fakeSpawner } from './support/fake-process.js';
import { ofType } from './support/timeline.js';
import { removeTempDirs, REPO_ROOT, tempDir } from './support/tmp.js';
import { fakeWorkspace, passingChecks } from './support/workspace.js';

afterAll(removeTempDirs);

const options = { tasks: [task('T1'), task('T2')], costUsd: 0.01 };
const entries = (text: string) => text.trim().split('\n').map((line) => JSON.parse(line) as { type: string });
const nameOf = (role: string, taskId: string | null, attempt: number) =>
  `${role}${taskId ? `-${taskId}` : ''}-${attempt}.jsonl`;

describe('transcripts', () => {
  it('has one file for every agent call, with what the agent did', async () => {
    const setup = await harness(options);
    const result = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
    const events = await readEvents(setup.store, result.runDir);
    const started = ofType(events, 'agent_started');
    expect(started.length).toBe(10);
    for (const event of started) {
      const name = nameOf(event.payload.role, event.taskId, event.payload.attempt);
      const text = await setup.store.readText(join(result.runDir, 'transcripts', name));
      const lines = entries(text ?? '');
      expect(lines[0], name).toMatchObject({ type: 'relay_call', callId: event.payload.callId });
      expect(lines.map((l) => l.type), name).toEqual(['relay_call', 'cost_update', 'result']);
    }
  });

  it('keeps a failed call\'s transcript, and adds the next try to the same file', async () => {
    const setup = await harness({ tasks: [task('T1')], costUsd: 0.01 });
    const good = setup.deps.runner;
    let failed = false;
    const breaking: Runner = {
      async *run(call, signal) {
        if (call.role === 'builder' && !failed) {
          failed = true;
          call.transcript?.('{"type":"half"}');
          throw new Error('boom');
        }
        yield* good.run(call, signal);
      },
    };
    setup.deps.runner = breaking;
    const paused = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
    const file = join(paused.runDir, 'transcripts', 'builder-T1-1.jsonl');
    expect(entries((await setup.store.readText(file))!).map((l) => l.type)).toEqual(['relay_call', 'half']);
    await resumeRun({ targetDir: setup.targetDir, runId: 'run-1' }, setup.deps);
    expect(entries((await setup.store.readText(file))!).map((l) => l.type))
      .toEqual(['relay_call', 'half', 'relay_call', 'cost_update', 'result']);
  });

  it('has none for the merge Relay does by itself, and one when the Integrator is called', async () => {
    const run = async (conflict: boolean) => {
      const setup = await harness({ tasks: [task('T1')] });
      setup.deps.workspace = fakeWorkspace(
        conflict ? { startMerge: async () => ({ status: 'conflict', files: ['a.js'] }) } : {},
      ).workspace;
      setup.deps.checks = passingChecks();
      const result = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
      return setup.store.readText(join(result.runDir, 'transcripts', 'integrator-T1-1.jsonl'));
    };
    expect(await run(false)).toBeNull();
    expect(await run(true)).toContain('"result"');
  });

  it('gets every line the Claude runner reads, whether or not Relay understands it', async () => {
    const recorded = readFileSync(join(REPO_ROOT, 'fixtures', 'recorded', 'denials.jsonl'), 'utf8');
    const fake = fakeSpawner(() => ({ stdout: `not json\n${recorded.replaceAll('\r\n', '\n')}`, exitCode: 0 }));
    const dir = tempDir();
    const seen: string[] = [];
    const call: AgentCall = {
      callId: 'builder:1', role: 'builder', agentId: 'builder', taskId: null, attempt: 1,
      definition: loadAgents({ relayRoot: REPO_ROOT, targetDir: dir }).builder!, prompt: 'x',
      input: { specPath: 's', task: null, answers: [], feedback: [], planErrors: [] },
      cwd: dir, runDir: join(dir, 'run'), protectedPaths: [], editable: [],
      commands: DEFAULT_CONFIG.commands, testPaths: DEFAULT_CONFIG.testPaths, limits: DEFAULT_CONFIG.budget,
      transcript: (line) => void seen.push(line),
    };
    const runner = new ClaudeCodeRunner({ hookScript: 'hook-main.js', spawn: fake.spawn, env: {} });
    try {
      for await (const event of runner.run(call, new AbortController().signal)) void event;
    } catch {
      // The recording ends without a Builder result, which is beside the point here.
    }
    const expected = `not json\n${recorded}`.split(/\r?\n/).filter(Boolean);
    expect(seen).toEqual(expected);
  });
});
