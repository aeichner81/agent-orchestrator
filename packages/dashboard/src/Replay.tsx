// AC-40, AC-8: a recorded run, shown one event at a time. Everything stays in the browser.
import { useEffect, useMemo, useState } from 'react';
import { parseEventLog, type RelayEvent } from '@agent-relay/core/browser';
import { Controls } from './components/Controls.js';
import type { FetchDiff } from './components/DetailPane.js';
import { RunView } from './components/RunView.js';
import { buildModel, type Model } from './model/model.js';
import { delayMs } from './model/playback.js';

interface Recording {
  events: RelayEvent[];
  /** From the viewer's computer, so the site has no diffs for it. */
  picked: boolean;
}

interface Props {
  /** The log built into the site, or null if there is none. */
  load: () => Promise<string | null>;
  fetchDiff: FetchDiff;
}

const noDiff: FetchDiff = async () => null;

function read(text: string): RelayEvent[] {
  // A file saved by hand may use Windows line ends or lack the last one.
  const { events } = parseEventLog(`${text.replaceAll('\r\n', '\n').replace(/\n+$/, '')}\n`.replace(/^\n$/, ''));
  if (events.length === 0) throw new Error('That file holds no events.');
  if (events[0]!.type !== 'run_started') throw new Error('That log does not start with a run.');
  // Fails here, and not while it is on screen, if the events don't follow from each other.
  buildModel(events);
  return events;
}

export function Replay({ load, fetchDiff }: Props) {
  const [recording, setRecording] = useState<Recording | null>(null);
  const [loading, setLoading] = useState(true);
  const [position, setPosition] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [problem, setProblem] = useState<string | null>(null);
  const events = useMemo(() => recording?.events ?? [], [recording]);

  const show = (text: string, picked: boolean) => {
    try {
      setRecording({ events: read(text), picked });
      setPosition(1);
      setPlaying(false);
      setProblem(null);
    } catch (error) {
      setProblem((error as Error).message);
    }
  };

  useEffect(() => {
    let wanted = true;
    load()
      .catch(() => null)
      .then((text) => {
        if (!wanted) return;
        // A file the viewer chose while this was loading wins.
        if (text !== null) show(text, false);
        setLoading(false);
      });
    return () => {
      wanted = false;
    };
    // The built-in log is loaded once.
  }, []);

  useEffect(() => {
    if (!playing) return undefined;
    if (position >= events.length) {
      setPlaying(false);
      return undefined;
    }
    const timer = setTimeout(() => setPosition(position + 1), delayMs(events, position, speed));
    return () => clearTimeout(timer);
  }, [playing, position, speed, events]);

  const model = useMemo((): Model => {
    const shown = events.slice(0, position);
    const built = buildModel(shown);
    // Elapsed time is that of the recording so far, not counted up from today.
    const endedAt = built.meters.endedAt ?? shown.at(-1)?.ts ?? null;
    return { ...built, meters: { ...built.meters, endedAt } };
  }, [events, position]);

  const toggle = () => {
    if (!playing && position >= events.length) setPosition(1);
    setPlaying(!playing);
  };

  const { run } = model;
  return (
    <main>
      <header>
        <h1>Agent Relay</h1>
        <span className="tag">replay</span>
        {run && <span className="muted">Run {run.runId}</span>}
        {model.meters.demo && <span className="tag">demo</span>}
      </header>
      <Controls
        position={position} total={events.length} playing={playing} speed={speed}
        onToggle={toggle} onSpeed={setSpeed}
        onSeek={setPosition}
        onFile={(file) => void file.text().then((text) => show(text, true))}
      />
      {problem && <p role="alert" className="notice">{problem}</p>}
      {run ? (
        <RunView
          key={run.runId} model={{ ...model, run }}
          fetchDiff={recording?.picked ? noDiff : fetchDiff}
        />
      ) : (
        <p className="muted">{loading ? 'Loading…' : 'No recorded run here. Open a log to replay it.'}</p>
      )}
    </main>
  );
}
