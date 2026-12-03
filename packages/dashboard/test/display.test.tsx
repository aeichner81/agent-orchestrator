// @vitest-environment jsdom
// AC-36 and AC-38: labels stay clear of blocks, and a missing diff is explained correctly.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { parseEventLog, type RelayEvent } from '@agent-relay/core/browser';
import { RunView } from '../src/components/RunView.js';
import { Swimlanes } from '../src/components/Swimlanes.js';
import { buildModel, type Model } from '../src/model/model.js';
import recorded from './fixtures/rework.jsonl?raw';

const { events } = parseEventLog(recorded.replaceAll('\r\n', '\n'));
afterEach(cleanup);

async function missingDiff(list: RelayEvent[]) {
  const model = buildModel(list);
  render(<RunView model={{ ...model, run: model.run! }} fetchDiff={async () => null} />);
  await act(async () => void fireEvent.click(screen.getAllByRole('button', { name: /Builder T1/ })[0]!));
}

describe('a block without a diff (AC-38)', () => {
  it('does not mention demo runs in a real run', async () => {
    await missingDiff(events);
    expect(screen.getByText('No diff for this block.')).toBeTruthy();
    expect(screen.queryByText(/demo/i)).toBeNull();
  });

  it('says why in a demo run', async () => {
    await missingDiff(
      events.map((e) => (e.type === 'run_started' ? { ...e, payload: { ...e.payload, demo: true } } : e)),
    );
    expect(screen.getByText('No diff for this block. Demo runs have none.')).toBeTruthy();
  });
});

describe('a rejection back to the same lane (AC-36)', () => {
  it('puts its label above the blocks, not across them', () => {
    const built = buildModel(events);
    const first = built.blocks.find((b) => b.lane === 'builder:T1')!;
    const model: Model = {
      ...built,
      lanes: [{ id: 'builder:T1', label: 'Builder T1' }],
      blocks: [{ ...first, start: 1, end: 2 }],
      arrows: [{
        from: { lane: 'builder:T1', step: 2 },
        to: { lane: 'builder:T1', step: 4 },
        rejection: true,
        label: 'the Builder changed nothing',
        details: [],
      }],
      steps: 4,
    };
    const { container } = render(<Swimlanes model={model} selected={null} onSelect={() => {}} />);
    const blockTop = Number(container.querySelector('.block rect')!.getAttribute('y'));
    const baseline = Number(container.querySelector('.arrow text')!.getAttribute('y'));
    // The baseline leaves room for the letters that hang below it.
    expect(baseline).toBeLessThanOrEqual(blockTop - 3);
    expect(baseline).toBeGreaterThan(0);
  });
});
