// Finds the run the dashboard shows (D70).
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const runsDir = (repo: string) => join(repo, '.relay', 'runs');
export const RUN_ID = /^[A-Za-z0-9_-]+$/;

/** The named run, or the newest. Run IDs start with their date and time. Null if there is none. */
export function findRun(repo: string, runId?: string): string | null {
  const hasLog = (id: string) => existsSync(join(runsDir(repo), id, 'events.jsonl'));
  if (runId !== undefined) return RUN_ID.test(runId) && hasLog(runId) ? runId : null;
  let names: string[];
  try {
    names = readdirSync(runsDir(repo));
  } catch {
    return null;
  }
  return names.filter((name) => RUN_ID.test(name) && hasLog(name)).sort().at(-1) ?? null;
}
