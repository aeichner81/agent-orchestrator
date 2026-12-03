// Replay timing (D79). Pure: a position is how many events have been shown.
import type { RelayEvent } from '@agent-relay/core/browser';

export const SPEEDS = [0.5, 1, 2, 4, 8];
const LONGEST_WAIT_MS = 2000;

/** How long to wait before showing the event after `position`: the recorded gap, capped. */
export function delayMs(events: RelayEvent[], position: number, speed: number): number {
  const last = events[position - 1];
  const next = events[position];
  if (!last || !next) return 0;
  const gap = Math.max(0, Date.parse(next.ts) - Date.parse(last.ts));
  return Math.min(gap, LONGEST_WAIT_MS) / speed;
}
