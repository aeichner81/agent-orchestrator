import { useMemo, useState } from 'react';
import { Board } from './components/Board.js';
import { DetailPane, type FetchDiff } from './components/DetailPane.js';
import { Meters } from './components/Meters.js';
import { Swimlanes } from './components/Swimlanes.js';
import { buildModel } from './model/model.js';
import { useEvents, type Source } from './useEvents.js';

export function App({ createSource, fetchDiff }: { createSource: () => Source; fetchDiff: FetchDiff }) {
  const feed = useEvents(createSource);
  const model = useMemo(() => buildModel(feed.events), [feed.events]);
  const [selected, setSelected] = useState<string | null>(null);
  const block = model.blocks.find((b) => b.key === selected) ?? null;

  return (
    <main>
      <header>
        <h1>Agent Relay</h1>
        {model.run && <span className="muted">Run {model.run.runId}</span>}
        {model.meters.demo && <span className="tag">demo</span>}
        {!feed.connected && <span className="tag warn">⚠ connection lost, retrying</span>}
      </header>
      {model.run === null ? (
        <p className="muted">Waiting for a run. Start one with <code>relay run</code>.</p>
      ) : (
        <>
          <Meters meters={model.meters} />
          <Board columns={model.board} />
          <div className="work">
            <Swimlanes model={model} selected={selected} onSelect={setSelected} />
            <DetailPane block={block} runId={model.run.runId} targetDir={model.run.targetDir} fetchDiff={fetchDiff} />
          </div>
        </>
      )}
    </main>
  );
}
