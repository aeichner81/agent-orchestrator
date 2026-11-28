// The scripted runner behind every test and the demo (NFR-2). Supports AC-1, 4, 11, 17, 18.
import { describe, expect, it } from 'vitest';
import { FakeRunner, type AgentCall, type AgentRole, type RunnerEvent } from '../src/index.js';

const call = (role: AgentRole, taskId: string | null, attempt = 1) =>
  ({ role, taskId, attempt, callId: `${role}:${taskId}:${attempt}` }) as AgentCall;

async function collect(runner: FakeRunner, agentCall: AgentCall, signal = new AbortController().signal) {
  const events: RunnerEvent[] = [];
  for await (const event of runner.run(agentCall, signal)) events.push(event);
  return events;
}

const build = (taskId: string, attempt: number, summary: string) => ({
  role: 'builder',
  taskId,
  attempt,
  events: [{ type: 'tool_used', tool: 'Write', summary: `${taskId}.ts` }],
  result: { kind: 'build', summary },
});

describe('FakeRunner', () => {
  const script = { calls: [build('T1', 2, 'second'), build('T1', 1, 'first'), build('T2', 1, 'other')] };

  it('replays the entry for the role, task and attempt, ending with the result', async () => {
    const runner = new FakeRunner(script);
    expect(await collect(runner, call('builder', 'T1', 1))).toEqual([
      { type: 'tool_used', tool: 'Write', summary: 'T1.ts' },
      { type: 'result', result: { kind: 'build', summary: 'first' } },
    ]);
    expect((await collect(runner, call('builder', 'T1', 2))).at(-1)).toMatchObject({
      result: { summary: 'second' },
    });
    expect((await collect(runner, call('builder', 'T2'))).at(-1)).toMatchObject({
      result: { summary: 'other' },
    });
  });

  it('gives the same answer when a call is run again, as after a resume', async () => {
    const runner = new FakeRunner(script);
    const first = await collect(runner, call('builder', 'T1'));
    expect(await collect(runner, call('builder', 'T1'))).toEqual(first);
    expect(runner.calls).toHaveLength(2);
  });

  it('fails loudly when there is no entry for a call', async () => {
    await expect(collect(new FakeRunner(script), call('tester', 'T1'))).rejects.toThrow(
      /no scripted response.*tester.*T1.*attempt 1/i,
    );
  });

  it.each([
    ['not a script', { nope: true }, /script/i],
    ['an unknown role', { calls: [{ role: 'chef', attempt: 1, result: { kind: 'build', summary: '' } }] }, /script/i],
    ['a result of the wrong kind for the role', { calls: [{ ...build('T1', 1, 'x'), role: 'tester' }] }, /tester.*test/i],
    ['review changes without points', { calls: [{ role: 'reviewer', taskId: 'T1', result: { kind: 'review', approved: false, points: [] } }] }, /numbered point/i],
    ['two entries for the same call', { calls: [build('T1', 1, 'a'), build('T1', 1, 'b')] }, /more than once/i],
  ])('rejects %s when it loads', (_name, bad, message) => {
    expect(() => new FakeRunner(bad)).toThrow(message);
  });

  it('can hold a result back until the test releases it', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const runner = new FakeRunner(script, { hold: () => gate });
    const seen: string[] = [];
    const done = (async () => {
      for await (const event of runner.run(call('builder', 'T1'), new AbortController().signal)) {
        seen.push(event.type);
      }
    })();
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toEqual(['tool_used']);
    release();
    await done;
    expect(seen).toEqual(['tool_used', 'result']);
  });

  it('stops when aborted, even while holding', async () => {
    const controller = new AbortController();
    const runner = new FakeRunner(script, { hold: () => new Promise<void>(() => {}) });
    const done = collect(runner, call('builder', 'T1'), controller.signal);
    controller.abort();
    await expect(done).rejects.toThrow(/abort/i);
  });
});
