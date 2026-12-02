// @vitest-environment jsdom
// AC-35 to AC-39: the page, fed by a stand-in event source, and clicked like a person would.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { parseEventLog, type RelayEvent } from '@agent-relay/core/browser';
import { App } from '../src/App.js';
import type { Source } from '../src/useEvents.js';
// Recorded from the real engine with scripted agents: one task, sent back once by the Reviewer.
import recorded from './fixtures/rework.jsonl?raw';

const { events } = parseEventLog(recorded.replaceAll('\r\n', '\n'));
afterEach(cleanup);

function fakeSource() {
  const listeners = new Map<string, Array<(event: { data: string }) => void>>();
  let closed = false;
  const source: Source = {
    addEventListener: (name, listener) => void listeners.set(name, [...(listeners.get(name) ?? []), listener]),
    close: () => void (closed = true),
  };
  const emit = (name: string, data: string) =>
    act(async () => {
      for (const listener of listeners.get(name) ?? []) listener({ data });
    });
  const run = (runId = 'run-1') => emit('run', JSON.stringify({ runId, targetDir: '/t' }));
  const send = async (list: RelayEvent[]) => {
    for (const event of list) await emit('message', JSON.stringify(event));
  };
  return { source, emit, run, send, closed: () => closed };
}

async function open(diffs: Record<string, string> = {}) {
  const fake = fakeSource();
  const asked: string[] = [];
  const view = render(
    <App
      createSource={() => fake.source}
      fetchDiff={async (name, runId) => {
        asked.push(`${runId}/${name}`);
        return diffs[name] ?? null;
      }}
    />,
  );
  return { ...fake, asked, view };
}

const region = (name: string) => within(screen.getByRole('region', { name }));
const click = async (element: Element) => act(async () => void fireEvent.click(element));

describe('the page', () => {
  it('says it is waiting before there is a run', async () => {
    const page = await open();
    await page.emit('waiting', '{}');
    expect(screen.getByText(/waiting for a run/i)).toBeTruthy();
  });

  it('updates as events arrive (AC-35)', async () => {
    const page = await open();
    await page.run();
    await page.send(events.slice(0, 2));
    expect(region('Swimlanes').getByText('Analyst')).toBeTruthy();
    expect(region('Swimlanes').queryByText('Builder T1')).toBeNull();
    await page.send(events.slice(2));
    expect(region('Swimlanes').getByText('Builder T1')).toBeTruthy();
  });

  it('starts over on a reset, and ignores a line it cannot read', async () => {
    const page = await open();
    await page.run();
    await page.send(events);
    await page.emit('message', 'not json');
    await page.emit('message', '{"type":"unknown"}');
    expect(region('Swimlanes').getByText('Builder T1')).toBeTruthy();
    await page.emit('reset', '{}');
    await page.run('run-2');
    expect(screen.queryByText('Builder T1')).toBeNull();
  });

  it('starts over if another run is shown without a reset', async () => {
    const page = await open();
    await page.run();
    await page.send(events);
    await page.run('run-2');
    expect(screen.queryByText('Builder T1')).toBeNull();
  });

  it('closes the stream when it goes away', async () => {
    const page = await open();
    page.view.unmount();
    expect(page.closed()).toBe(true);
  });
});

describe('what it shows', () => {
  async function full(diffs?: Record<string, string>) {
    const page = await open(diffs);
    await page.run();
    await page.send(events);
    return page;
  }

  it('has the board with its seven columns and round counts (AC-37)', async () => {
    await full();
    const board = region('Task board');
    for (const column of ['Queued', 'Building', 'Testing', 'In review', 'Integrating', 'Done', 'Needs human']) {
      expect(board.getByRole('heading', { name: new RegExp(`^${column}`) })).toBeTruthy();
    }
    expect(board.getByText('Tip')).toBeTruthy();
    expect(board.getByText('2 rounds')).toBeTruthy();
  });

  it('has the meters, with cost labelled as an estimate (AC-39, NFR-5)', async () => {
    await full();
    const meters = region('Meters');
    expect(meters.getByText(/of \$25\.00/)).toBeTruthy();
    expect(meters.getByText(/estimated equivalent API cost/i)).toBeTruthy();
    expect(meters.getByText('1 / 1')).toBeTruthy();
    expect(meters.getByText(/elapsed/i)).toBeTruthy();
    expect(meters.getByRole('row', { name: /builder:T1.*200.*20/ })).toBeTruthy();
    expect(meters.getByText(/finished: completed/i)).toBeTruthy();
  });

  it('draws the rejection as an arrow labelled with the reason (AC-36)', async () => {
    const { view } = await full();
    expect(view.container.querySelectorAll('.arrow.rejection')).toHaveLength(1);
    expect(region('Swimlanes').getByText('changes requested')).toBeTruthy();
  });

  it('shows a block\'s prompt, tools, verdict and diff when clicked (AC-38)', async () => {
    const page = await full({ 'reviewer-T1-1.patch': '+const tip = 1;' });
    expect(region('Details').getByText(/click a block/i)).toBeTruthy();
    await click(region('Swimlanes').getByRole('button', { name: /Reviewer T1, attempt 1/ }));
    const details = region('Details');
    expect(details.getByText(/reviewer: T1 "Tip"/)).toBeTruthy();
    expect(details.getByText(/request changes/i)).toBeTruthy();
    expect(details.getByText('Round to cents')).toBeTruthy();
    expect(details.getByText('+const tip = 1;')).toBeTruthy();
    expect(page.asked).toEqual(['run-1/reviewer-T1-1.patch']);
  });

  it('can be used from the keyboard, and says when there is no diff', async () => {
    await full();
    const block = region('Swimlanes').getByRole('button', { name: /Builder T1, attempt 1/ });
    await act(async () => void fireEvent.keyDown(block, { key: 'Enter' }));
    expect(region('Details').getByText(/no diff/i)).toBeTruthy();
  });

  it('says why a run is paused and how to carry on', async () => {
    const page = await open();
    await page.run();
    const paused = {
      ts: events.at(-2)!.ts, agent: 'engine', taskId: null, type: 'run_paused',
      payload: { kind: 'rate_limit', reason: 'The usage limit was reached', spentUsd: 1, capUsd: null },
    } as RelayEvent;
    await page.send([events[0]!, paused]);
    expect(screen.getByText(/The usage limit was reached/)).toBeTruthy();
    expect(screen.getByText('relay resume run-1 --repo "' + (events[0] as { payload: { targetDir: string } }).payload.targetDir + '"')).toBeTruthy();
  });
});
