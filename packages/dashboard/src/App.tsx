import { useMemo } from 'react';
import type { FetchDiff } from './components/DetailPane.js';
import { RunView } from './components/RunView.js';
import { buildModel } from './model/model.js';
import { useEvents, type Source } from './useEvents.js';

export function App({ createSource, fetchDiff }: { createSource: () => Source; fetchDiff: FetchDiff }) {
  const feed = useEvents(createSource);
  const model = useMemo(() => buildModel(feed.events), [feed.events]);
  const { run } = model;

  return (
    <main>
      <header>
        <h1>Agent Relay</h1>
        {model.run && <span className="muted">Run {model.run.runId}</span>}
        {model.meters.demo && <span className="tag">demo</span>}
        {!feed.connected && <span className="tag warn">⚠ connection lost, retrying</span>}
      </header>
      {run === null ? (
        <p className="muted">Waiting for a run. Start one with <code>relay run</code>.</p>
      ) : (
        <RunView key={run.runId} model={{ ...model, run }} fetchDiff={fetchDiff} />
      )}
    </main>
  );
}
