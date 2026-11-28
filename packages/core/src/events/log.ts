import { join } from 'node:path';
import type { Store } from '../store.js';
import { reduce, replay, type RunState } from './reducer.js';
import { RelayEventSchema, type RelayEvent } from './types.js';

export const EVENTS_FILE = 'events.jsonl';
export const STATE_FILE = 'run.json';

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

/** The append-only events.jsonl of one run, plus run.json, which is always derived from it. */
export class RunLog {
  private current: RunState | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;

  constructor(
    private readonly store: Store,
    readonly runDir: string,
  ) {}

  static async open(store: Store, runDir: string): Promise<RunLog> {
    const path = join(runDir, EVENTS_FILE);
    const text = await store.readText(path);
    const parsed = parseEventLog(text ?? '');
    if (parsed.events.length === 0) throw new Error(`No events to resume from in ${path}`);
    // Cut off a half-written line so that the next append starts on a fresh one.
    if (parsed.committed !== text) await store.writeText(path, parsed.committed);

    const log = new RunLog(store, runDir);
    log.current = replay(parsed.events);
    await log.saveState();
    return log;
  }

  get state(): RunState {
    if (!this.current) throw new Error('The run has no events yet');
    return this.current;
  }

  /** Appends are serialised, so concurrent agents can't interleave lines. */
  append(event: RelayEvent): Promise<RunState> {
    this.pending++;
    const result = this.queue.then(() => this.write(event)).finally(() => this.pending--);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** True while an append is still waiting to be applied to the state. */
  get isWriting(): boolean {
    return this.pending > 0;
  }

  /** Resolves when the appends queued so far are done. */
  async settled(): Promise<void> {
    await this.queue;
  }

  private async write(event: RelayEvent): Promise<RunState> {
    const valid = RelayEventSchema.parse(event);
    const next = reduce(this.current, valid);
    await this.store.appendText(join(this.runDir, EVENTS_FILE), `${JSON.stringify(valid)}\n`);
    this.current = next;
    await this.saveState();
    return next;
  }

  private async saveState(): Promise<void> {
    const json = `${JSON.stringify(this.state, null, 2)}\n`;
    await this.store.writeText(join(this.runDir, STATE_FILE), json);
  }
}
