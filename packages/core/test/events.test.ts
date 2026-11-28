// NFR-3 (append-only events) and AC-27 (run.json can be rebuilt from events.jsonl alone).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  MemoryStore, NodeStore, parseEventLog, RelayEventSchema, replay, RunLog,
} from '../src/index.js';
import { ev, oneOfEach, started } from './support/events.js';
import { removeTempDirs, tempDir } from './support/tmp.js';

afterAll(removeTempDirs);

const note = (text: string) => ev('message', { callId: null, kind: 'note', text, question: null });

describe('event types (NFR-3, D17)', () => {
  it('covers the listed types plus the five added ones', () => {
    expect(new Set(oneOfEach().map((e) => e.type))).toEqual(
      new Set([
        'run_started', 'agent_started', 'tool_used', 'message', 'handoff', 'verdict', 'gate',
        'merge', 'cost_update', 'error', 'run_finished',
        'agent_finished', 'task_status', 'plan_accepted', 'run_paused', 'run_resumed',
      ]),
    );
  });

  it('round-trips every type through JSON', () => {
    for (const event of oneOfEach()) {
      expect(RelayEventSchema.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
    }
  });

  it.each(['ts', 'agent', 'taskId', 'payload'])('requires %s', (field) => {
    const broken: Record<string, unknown> = { ...started() };
    delete broken[field];
    expect(RelayEventSchema.safeParse(broken).success).toBe(false);
  });
});

describe('RunLog on disk', () => {
  const setup = () => {
    const runDir = join(tempDir(), '.relay', 'runs', 'r1');
    return {
      runDir,
      log: new RunLog(new NodeStore(), runDir),
      events: () => readFileSync(join(runDir, 'events.jsonl'), 'utf8'),
      snapshot: () => JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')) as unknown,
    };
  };

  it('writes one line per event and never changes earlier bytes', async () => {
    const { log, events } = setup();
    let previous = '';
    for (const event of oneOfEach()) {
      await log.append(event);
      const now = events();
      expect(now.startsWith(previous)).toBe(true);
      expect(now.slice(previous.length)).toBe(`${JSON.stringify(event)}\n`);
      previous = now;
    }
  });

  it('keeps run.json equal to a rebuild from the events after every append (AC-27)', async () => {
    const { log, events, snapshot } = setup();
    for (const event of oneOfEach()) {
      await log.append(event);
      expect(snapshot()).toEqual(replay(parseEventLog(events()).events));
    }
    expect(snapshot()).toEqual(log.state);
  });

  it('serialises concurrent appends in call order', async () => {
    const { log, events, snapshot } = setup();
    await log.append(started());
    const texts = Array.from({ length: 40 }, (_, i) => `n${i} ${'x'.repeat(500)}`);
    await Promise.all(texts.map((text) => log.append(note(text))));
    const written = parseEventLog(events()).events.slice(1);
    expect(written.map((e) => (e.type === 'message' ? e.payload.text : ''))).toEqual(texts);
    expect(snapshot()).toEqual(log.state);
  });

  it('refuses an invalid event and writes nothing', async () => {
    const { log, events } = setup();
    await log.append(started());
    const before = events();
    await expect(log.append({ ...note('x'), ts: 'yesterday' })).rejects.toThrow();
    expect(events()).toBe(before);
  });

  it('requires the first event to be run_started', async () => {
    await expect(setup().log.append(note('x'))).rejects.toThrow(/run_started/);
  });
});

describe('reading a log back', () => {
  const line = (event: unknown) => `${JSON.stringify(event)}\n`;

  it('drops only an unfinished last line', () => {
    const text = line(started()) + '{"ts":"2026';
    const parsed = parseEventLog(text);
    expect(parsed.events).toEqual([started()]);
    expect(parsed.committed).toBe(line(started()));
  });

  it('treats a bad line anywhere else as corruption and names it', () => {
    const text = line(started()) + 'garbage\n' + line(note('x'));
    expect(() => parseEventLog(text)).toThrow(/line 2/);
  });

  it('repairs the tail on open, so the next append starts on a new line', async () => {
    const store = new MemoryStore();
    await store.writeText('run/events.jsonl', line(started()) + '{"half');
    const log = await RunLog.open(store, 'run');
    await log.append(note('after'));
    expect(await store.readText('run/events.jsonl')).toBe(line(started()) + line(note('after')));
    expect(JSON.parse((await store.readText('run/run.json')) ?? '')).toEqual(log.state);
  });

  it('fails clearly when there is nothing to open', async () => {
    await expect(RunLog.open(new MemoryStore(), 'missing')).rejects.toThrow(/no events/i);
  });
});

describe('reducer', () => {
  it('is pure: reducing does not change earlier states or events', () => {
    const events = oneOfEach();
    const copy = structuredClone(events);
    const partial = replay(events.slice(0, 5));
    const partialCopy = structuredClone(partial);
    replay(events);
    expect(events).toEqual(copy);
    expect(partial).toEqual(partialCopy);
  });

  it('totals cost per agent and per run', () => {
    const cost = (agent: string, costUsd: number) =>
      ev('cost_update', { callId: 'c', role: 'builder', costUsd, inputTokens: 10, outputTokens: 1 }, agent);
    const state = replay([started(), cost('builder:T1', 1), cost('builder:T2', 2), cost('builder:T1', 0.5)]);
    expect(state.cost.totalUsd).toBeCloseTo(3.5);
    expect(state.cost.byAgent['builder:T1']).toEqual({ usd: 1.5, inputTokens: 20, outputTokens: 2 });
  });
});
