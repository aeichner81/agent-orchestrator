// The live feed: the server's events, kept as a list. The browser reconnects by itself.
import { useEffect, useState } from 'react';
import { RelayEventSchema, type RelayEvent } from '@agent-relay/core/browser';

/** The part of EventSource that is used, so that tests can stand in for it. */
export interface Source {
  addEventListener(name: string, listener: (event: { data: string }) => void): void;
  close(): void;
}

export interface Feed {
  runId: string | null;
  events: RelayEvent[];
  connected: boolean;
}

const EMPTY: Feed = { runId: null, events: [], connected: true };

function parse<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function useEvents(createSource: () => Source): Feed {
  const [feed, setFeed] = useState<Feed>(EMPTY);
  useEffect(() => {
    const source = createSource();
    source.addEventListener('run', ({ data }) => {
      const run = parse<{ runId: string }>(data);
      if (!run) return;
      // Another run than the one on screen replaces it.
      setFeed((f) => ({
        runId: run.runId,
        events: f.runId === null || f.runId === run.runId ? f.events : [],
        connected: true,
      }));
    });
    source.addEventListener('message', ({ data }) => {
      const event = RelayEventSchema.safeParse(parse(data));
      if (event.success) setFeed((f) => ({ ...f, events: [...f.events, event.data], connected: true }));
    });
    source.addEventListener('reset', () => setFeed(EMPTY));
    source.addEventListener('waiting', () => setFeed(EMPTY));
    source.addEventListener('error', () => setFeed((f) => ({ ...f, connected: false })));
    source.addEventListener('open', () => setFeed((f) => ({ ...f, connected: true })));
    return () => source.close();
    // The source is made once.
  }, []);
  return feed;
}
