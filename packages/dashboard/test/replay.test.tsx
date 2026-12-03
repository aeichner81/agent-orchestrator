// @vitest-environment jsdom
// AC-40: a recorded log is played, paused, sped up and scrubbed, and another can be loaded.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseEventLog } from '@agent-relay/core/browser';
import { delayMs } from '../src/model/playback.js';
import { Replay } from '../src/Replay.js';
import recorded from './fixtures/rework.jsonl?raw';

const log = recorded.replaceAll('\r\n', '\n');
const { events } = parseEventLog(log);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const click = (name: RegExp) => act(async () => void fireEvent.click(screen.getByRole('button', { name })));
const slider = () => screen.getByRole('slider') as HTMLInputElement;
const at = () => Number(slider().value);
const scrub = (to: number) => act(async () => void fireEvent.change(slider(), { target: { value: String(to) } }));
const speed = (value: string) =>
  act(async () => void fireEvent.change(screen.getByRole('combobox', { name: /speed/i }), { target: { value } }));
const pick = async (text: string) => {
  const file = { name: 'events.jsonl', text: async () => text };
  await act(async () => void fireEvent.change(screen.getByLabelText(/open a log/i), { target: { files: [file] } }));
};
const lanes = () => within(screen.getByRole('region', { name: 'Swimlanes' }));

async function open(text: string | null = log) {
  const asked: string[] = [];
  render(
    <Replay
      load={async () => text}
      fetchDiff={async (name) => {
        asked.push(name);
        return '+a line';
      }}
    />,
  );
  await wait(0);
  return { asked };
}

describe('the delay between events', () => {
  it('follows the recording, divided by the speed', () => {
    expect(delayMs(events, 1, 1)).toBe(1000);
    expect(delayMs(events, 1, 4)).toBe(250);
  });

  it('is capped at two seconds', () => {
    const slow = [events[0]!, { ...events[1]!, ts: '2026-01-01T01:00:00.000Z' }];
    expect(delayMs(slow, 1, 1)).toBe(2000);
  });
});

describe('replay (AC-40)', () => {
  it('starts paused at the first event', async () => {
    await open();
    await wait(10_000);
    expect(at()).toBe(1);
    expect(slider().max).toBe(String(events.length));
  });

  it('plays, pauses and stops at the end', async () => {
    await open();
    await click(/^play/i);
    await wait(1000);
    expect(at()).toBe(2);
    await click(/pause/i);
    await wait(10_000);
    expect(at()).toBe(2);
    await click(/^play/i);
    for (let i = 0; i < events.length; i++) await wait(2000);
    expect(at()).toBe(events.length);
    expect(screen.getByRole('button', { name: /^play/i })).toBeTruthy();
    await click(/^play/i);
    expect(at()).toBe(1);
  });

  it('changes speed', async () => {
    await open();
    await speed('4');
    await click(/^play/i);
    await wait(250);
    expect(at()).toBe(2);
  });

  it('scrubs forwards and back', async () => {
    await open();
    expect(screen.queryByText('Builder T1')).toBeNull();
    await scrub(events.length);
    expect(lanes().getByText('Builder T1')).toBeTruthy();
    await scrub(2);
    expect(screen.queryByText('Builder T1')).toBeNull();
  });

  it('counts elapsed time from the recording, not from now', async () => {
    await open();
    await scrub(3);
    await wait(5000);
    expect(screen.getByText('Elapsed time').parentElement!.textContent).toBe('Elapsed time3s');
  });

  it('loads another log from a file, without asking the site for its diffs', async () => {
    const { asked } = await open(null);
    expect(screen.getByText(/no recorded run/i)).toBeTruthy();
    await pick(log);
    await scrub(events.length);
    await act(async () => void fireEvent.click(lanes().getAllByRole('button')[2]!));
    expect(asked).toEqual([]);
  });

  it('says why a file cannot be read, and keeps the run on screen', async () => {
    await open();
    await scrub(events.length);
    await pick('not json\n');
    expect(screen.getByRole('alert').textContent).toMatch(/line 1/);
    expect(lanes().getByText('Builder T1')).toBeTruthy();
    await pick('');
    expect(screen.getByRole('alert').textContent).toMatch(/no events/i);
  });
});
