// D71: serves the page, the event stream and the diff files, and nothing else.
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { findRun, RUN_ID, runsDir } from './runs.js';

export interface UiRequest {
  method?: string | undefined;
  url?: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  on(event: 'close', callback: () => void): unknown;
}

export interface UiResponse {
  writeHead(status: number, headers: Record<string, string>): unknown;
  write(chunk: string): unknown;
  end(chunk?: string | Buffer): unknown;
}

export interface HandlerOptions {
  repo: string;
  /** Follow only this run. Without it, the newest. */
  runId?: string;
  /** The built dashboard. */
  staticDir: string;
  /** How often the event log is read. Watching files is unreliable on Windows. */
  pollMs?: number;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const SAFE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
};
// A page on another site can point a name at this machine, but can't change the Host it sends.
const LOCAL_HOST = /^(127\.0\.0\.1|localhost)(:\d+)?$/;
const ASSET = /^\/assets\/([A-Za-z0-9_-][A-Za-z0-9._-]*)$/;
const DIFF = /^\/api\/diff\/([A-Za-z]+-[A-Za-z0-9_-]+-\d+\.patch)$/;

function send(res: UiResponse, status: number, type: string, body: string | Buffer): void {
  res.writeHead(status, { ...SAFE_HEADERS, 'Content-Type': type });
  res.end(body);
}

const refuse = (res: UiResponse, status: number, why: string) => send(res, status, 'text/plain; charset=utf-8', why);

function sendFile(res: UiResponse, path: string, type: string): void {
  let body: Buffer;
  try {
    body = readFileSync(path);
  } catch {
    return refuse(res, 404, 'Not found');
  }
  send(res, 200, type, body);
}

/** The lines that are complete. A line is committed once its newline is written. */
function committedLines(path: string): string[] {
  try {
    return readFileSync(path, 'utf8').split('\n').slice(0, -1);
  } catch {
    return [];
  }
}

function streamEvents(options: HandlerOptions, req: UiRequest, res: UiResponse): void {
  res.writeHead(200, { ...SAFE_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
  const [lastRun, lastCount] = String(req.headers['last-event-id'] ?? '').split(':');
  let runId: string | null = null;
  let count = 0;
  let first = true;
  let waiting = false;

  const emit = (event: string | null, data: string, id?: string) =>
    res.write(`${event ? `event: ${event}\n` : ''}${id ? `id: ${id}\n` : ''}data: ${data}\n\n`);

  const poll = () => {
    const current = findRun(options.repo, options.runId);
    if (current === null) {
      if (!waiting) emit('waiting', '{}');
      waiting = true;
      return;
    }
    waiting = false;
    const lines = committedLines(join(runsDir(options.repo), current, 'events.jsonl'));
    // A newer run, or a log that was rewritten shorter: the browser has to start again.
    if (current !== runId || lines.length < count) {
      const resuming = first && current === lastRun && Number(lastCount) <= lines.length;
      // A browser that reconnects with a place this log doesn't have must drop what it holds.
      if (!first || (lastRun && !resuming)) emit('reset', '{}');
      runId = current;
      count = resuming ? Number(lastCount) || 0 : 0;
      first = false;
      emit('run', JSON.stringify({ runId, targetDir: options.repo }));
    }
    for (; count < lines.length; count++) {
      emit(null, lines[count]!.replace(/\r$/, ''), `${current}:${count + 1}`);
    }
  };

  poll();
  const timer = setInterval(poll, options.pollMs ?? 500);
  req.on('close', () => clearInterval(timer));
}

export function createUiHandler(options: HandlerOptions) {
  return (req: UiRequest, res: UiResponse): void => {
    if (!LOCAL_HOST.test(String(req.headers.host ?? ''))) return refuse(res, 403, 'Forbidden');
    if (req.method !== 'GET') return refuse(res, 405, 'Only GET');
    // Not parsed as a URL, which would resolve ".." before it can be refused.
    const [path = '/', query = ''] = (req.url ?? '/').split('?');

    if (path === '/') return sendFile(res, join(options.staticDir, 'index.html'), TYPES['.html']!);
    if (path === '/api/events') return streamEvents(options, req, res);

    const diff = DIFF.exec(path)?.[1];
    if (diff) {
      const asked = new URLSearchParams(query).get('run');
      if (asked !== null && !RUN_ID.test(asked)) return refuse(res, 404, 'Not found');
      const runId = findRun(options.repo, options.runId ?? asked ?? undefined);
      if (!runId || (asked !== null && asked !== runId)) return refuse(res, 404, 'Not found');
      return sendFile(res, join(runsDir(options.repo), runId, 'diffs', diff), 'text/plain; charset=utf-8');
    }

    const asset = ASSET.exec(path)?.[1];
    const type = asset ? TYPES[extname(asset)] : undefined;
    if (asset && type) return sendFile(res, join(options.staticDir, 'assets', asset), type);
    return refuse(res, 404, 'Not found');
  };
}
