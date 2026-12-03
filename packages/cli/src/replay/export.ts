// AC-41: copies a run's log and diffs for publishing, with local folders stripped (D76, D78).
// This does not find secrets, or names written elsewhere in text: the operator reviews the result.
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseEventLog } from '@agent-relay/core';
import { findRun, runsDir } from '../ui/runs.js';

export interface Folder {
  path: string;
  /** What it is shown as. */
  as: string;
}

export interface ExportOptions {
  repo: string;
  runId: string;
  outDir: string;
  relayRoot: string;
  homeDir: string;
  /** Lines still naming this user are reported. */
  userName?: string;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches either slash, or the doubled backslash of a path quoted inside JSON. */
function pattern(path: string): RegExp {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]+/).map(escape);
  // Not followed by more of a name: /Users/ann is not the start of /Users/annabel.
  return new RegExp(`${parts.join('(?:\\\\\\\\|[\\\\/])')}(?![A-Za-z0-9_-])`, 'g');
}

/** Tool summaries are cut to a length with "…", which can leave only the start of a path. */
function stripCutPath(text: string, folders: Folder[]): string {
  if (!text.endsWith('…')) return text;
  const body = text.slice(0, -1);
  let best = { length: 0, as: '' };
  // Shortest first, so a cut that could be either is shown as the outer folder.
  for (const folder of [...folders].sort((a, b) => a.path.length - b.path.length)) {
    // At least the first folder and part of the next, so that ordinary words are left alone.
    const shortest = folder.path.indexOf(folder.path.includes('/') ? '/' : '\\', 1) + 2;
    for (let length = folder.path.length; length >= shortest && length > best.length; length--) {
      if (body.endsWith(folder.path.slice(0, length))) best = { length, as: folder.as };
    }
  }
  return best.length === 0 ? text : `${body.slice(0, -best.length)}${best.as}…`;
}

export function stripPaths(text: string, folders: Folder[]): string {
  // The cut end first: afterwards a shorter folder would already have replaced its beginning.
  return [...folders]
    .sort((a, b) => b.path.length - a.path.length)
    .reduce((result, folder) => result.replace(pattern(folder.path), folder.as), stripCutPath(text, folders));
}

/** Every string inside parsed JSON, so that escaping never hides a path. */
function stripValue(value: unknown, folders: Folder[]): unknown {
  if (typeof value === 'string') return stripPaths(value, folders);
  if (Array.isArray(value)) return value.map((item) => stripValue(item, folders));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [stripPaths(key, folders), stripValue(item, folders)]),
  );
}

/** A folder as written, and as the file system names it (on macOS /tmp is /private/tmp). */
function spellings(path: string, as: string): Folder[] {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    // The folder in an old log may be gone.
  }
  // A drive or root on its own would match everything.
  return [...new Set([path, real])].filter((p) => p.split(/[\\/]+/).filter(Boolean).length > 1).map((p) => ({ path: p, as }));
}

function patches(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.patch')).sort();
  } catch {
    return [];
  }
}

export function exportRun(options: ExportOptions): { events: number; diffs: number; mentions: string[] } {
  const repo = resolve(options.repo);
  const runId = findRun(repo, options.runId);
  if (!runId) throw new Error(`No run ${options.runId} in ${repo}`);
  const run = join(runsDir(repo), runId);
  const { events } = parseEventLog(readFileSync(join(run, 'events.jsonl'), 'utf8').replaceAll('\r\n', '\n'));
  const first = events[0];
  if (first?.type !== 'run_started') throw new Error(`The log of ${runId} does not start with a run`);

  const folders = [
    ...spellings(first.payload.targetDir, '/target'),
    ...spellings(repo, '/target'),
    ...spellings(resolve(options.relayRoot), '/relay'),
    ...spellings(options.homeDir, '/home'),
  ];
  const log = events.map((event) => `${JSON.stringify(stripValue(event, folders))}\n`).join('');
  parseEventLog(log);
  const files = new Map([['events.jsonl', log]]);
  for (const name of patches(join(run, 'diffs'))) {
    files.set(`diffs/${name}`, stripPaths(readFileSync(join(run, 'diffs', name), 'utf8'), folders));
  }

  // Everything has been read, so only now is the earlier export replaced.
  rmSync(options.outDir, { recursive: true, force: true });
  mkdirSync(join(options.outDir, 'diffs'), { recursive: true });
  const user = options.userName?.toLowerCase();
  const mentions: string[] = [];
  for (const [name, text] of files) {
    writeFileSync(join(options.outDir, name), text);
    text.split('\n').forEach((line, i) => {
      if (user && line.toLowerCase().includes(user)) mentions.push(`${name}:${i + 1}`);
    });
  }
  return { events: events.length, diffs: files.size - 1, mentions };
}
