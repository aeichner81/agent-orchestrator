// AC-36: one lane for each agent, blocks for what it does, arrows for handoffs, and red return
// arrows for rejections. Columns are events in order, all the same width (D69).
import { useEffect, useRef } from 'react';
import type { Block, Model } from '../model/model.js';
import { duration } from './Meters.js';

const STEP = 44;
const ROW = 46;
const BLOCK = 24;
const PAD = 12;

const MARK = { done: '', running: '…', failed: '✕', interrupted: '‖' } as const;
const VERDICT: Record<string, string> = { pass: '✓', approve: '✓', fail: '✕', request_changes: '↩' };

const label = (block: Block, lane: string) =>
  [
    `${lane}, attempt ${block.attempt}`,
    block.status,
    block.verdict ? block.verdict.verdict.replace('_', ' ') : '',
    block.durationMs === null ? '' : duration(block.durationMs),
  ].filter(Boolean).join(', ');

interface Props {
  model: Model;
  selected: string | null;
  onSelect: (key: string) => void;
}

export function Swimlanes({ model, selected, onSelect }: Props) {
  const rowOf = new Map(model.lanes.map((lane, i) => [lane.id, i]));
  const y = (lane: string) => (rowOf.get(lane) ?? 0) * ROW + ROW / 2;
  const x = (step: number) => PAD + step * STEP;
  const width = x(model.steps + 2);
  // Keeps the newest work in view, unless the reader has scrolled back to look at something.
  const chart = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useEffect(() => {
    const box = chart.current;
    if (box && following.current) box.scrollLeft = box.scrollWidth;
  }, [model.steps]);
  const height = model.lanes.length * ROW;

  return (
    <section aria-label="Swimlanes" className="swimlanes">
      <div className="lane-names">
        {model.lanes.map((lane) => (
          <div key={lane.id} style={{ height: ROW }}>{lane.label}</div>
        ))}
      </div>
      <div
        className="chart"
        ref={chart}
        onScroll={(event) => {
          const box = event.currentTarget;
          following.current = box.scrollLeft + box.clientWidth >= box.scrollWidth - STEP;
        }}
      >
        <svg width={width} height={height} role="group" aria-label="Agent activity in order">
          <defs>
            <marker id="head" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M0 0 L8 4 L0 8 z" className="head" />
            </marker>
            <marker id="head-back" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M0 0 L8 4 L0 8 z" className="head back" />
            </marker>
          </defs>
          {model.lanes.map((lane, i) => (
            <line key={lane.id} x1={0} x2={width} y1={(i + 1) * ROW - 0.5} y2={(i + 1) * ROW - 0.5} className="rule" />
          ))}
          {model.blocks.map((block) => {
            const name = model.lanes.find((l) => l.id === block.lane)!.label;
            const left = x(block.start - 1) + 2;
            const wide = Math.max(1, (block.end ?? model.steps + 1) - block.start + 1) * STEP - 4;
            const mark = (block.verdict && VERDICT[block.verdict.verdict]) || MARK[block.status];
            return (
              <g
                key={block.key}
                role="button"
                tabIndex={0}
                aria-label={label(block, name)}
                aria-pressed={selected === block.key}
                className={`block ${block.status}${selected === block.key ? ' selected' : ''}`}
                onClick={() => onSelect(block.key)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelect(block.key);
                  }
                }}
              >
                <title>{label(block, name)}</title>
                <rect x={left} y={y(block.lane) - BLOCK / 2} width={wide} height={BLOCK} rx={4} />
                <text x={left + wide / 2} y={y(block.lane) + 4} textAnchor="middle">
                  {`${block.attempt > 1 ? `#${block.attempt} ` : ''}${mark}`}
                </text>
              </g>
            );
          })}
          {model.arrows.map((arrow, i) => {
            const [x1, y1] = [x(arrow.from.step) - 4, y(arrow.from.lane)];
            const [x2, y2] = [x(arrow.to.step - 1) + 2, y(arrow.to.lane)];
            const bend = Math.max(18, Math.abs(x2 - x1) / 2);
            return (
              <g key={i} className={arrow.rejection ? 'arrow rejection' : 'arrow'}>
                <title>{[arrow.label, ...arrow.details].join('\n')}</title>
                <path
                  d={`M${x1} ${y1} C${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`}
                  markerEnd={`url(#${arrow.rejection ? 'head-back' : 'head'})`}
                />
                {arrow.rejection && (
                  <text
                    x={(x1 + x2) / 2}
                    // Within one lane the arrow runs level with the blocks, so the label goes above them.
                    y={y1 === y2 ? y1 - BLOCK / 2 - 3 : (y1 + y2) / 2 - 4}
                    textAnchor="middle"
                  >
                    {arrow.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      <p className="legend muted small">
        ✓ passed · ✕ failed · ↩ changes requested · … running · ‖ interrupted · #2 second attempt ·
        red arrows send work back
      </p>
    </section>
  );
}
