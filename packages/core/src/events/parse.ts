// Reading events.jsonl. No file access, so the dashboard can load it too.
import { RelayEventSchema, type RelayEvent } from './types.js';

export const EVENTS_FILE = 'events.jsonl';

/**
 * An event is committed once its newline is written. Anything after the last newline is a
 * half-written line from an interrupted run and is ignored. Any other bad line is an error.
 */
export function parseEventLog(text: string): { events: RelayEvent[]; committed: string } {
  const committed = text.slice(0, text.lastIndexOf('\n') + 1);
  const lines = committed.split('\n').slice(0, -1);
  const events = lines.map((line, index) => {
    try {
      return RelayEventSchema.parse(JSON.parse(line));
    } catch (error) {
      const message = `Corrupt event log at line ${index + 1}: ${(error as Error).message}`;
      throw new Error(message, { cause: error });
    }
  });
  return { events, committed };
}
