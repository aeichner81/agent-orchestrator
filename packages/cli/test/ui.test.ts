// AC-35, AC-38, D70, D71: the local server behind `relay ui`. Nothing listens: the handler is
// called with stand-in requests and responses (AC-9).
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { put, removeTempDirs, REPO_ROOT, tempDir } from '../../core/test/support/tmp.js';
import { main } from '../src/main.js';
import type { CliIo, UiOptions } from '../src/prompts.js';
import { createUiHandler } from '../src/ui/handler.js';
import { findRun } from '../src/ui/runs.js';

afterAll(removeTempDirs);

const RUN = '20260101-000000-aaaa';
const NEWER = '20260102-000000-bbbb';
const line = (n: number) => JSON.stringify({ n });

function project(lines = [line(1), line(2)], run = RUN) {
  const repo = tempDir();
  put(repo, `.relay/runs/${run}/events.jsonl`, lines.map((l) => `${l}\n`).join(''));
  put(repo, `.relay/runs/${run}/diffs/builder-T1-1.patch`, 'the patch');
  put(repo, `.relay/runs/${run}/transcripts/builder-T1-1.jsonl`, 'secret transcript');
  put(repo, `.relay/runs/${run}/spec.md`, 'secret spec');
  put(repo, 'secret.txt', 'secret file');
  const web = tempDir();
  put(web, 'index.html', '<!doctype html><div id="root"></div>');
  put(web, 'assets/app-1a2b.js', 'console.log(1)');
  return { repo, web, events: join(repo, '.relay', 'runs', run, 'events.jsonl') };
}

const closers: Array<() => void> = [];
afterEach(() => closers.splice(0).forEach((close) => close()));

interface Options {
  method?: string;
  headers?: Record<string, string>;
}

function request(handler: ReturnType<typeof createUiHandler>, url: string, options: Options = {}) {
  const response = { status: 0, headers: {} as Record<string, string>, body: '', ended: false };
  let onClose = () => {};
  handler(
    {
      method: options.method ?? 'GET',
      url,
      headers: { host: '127.0.0.1:4317', ...options.headers },
      on: (_event: string, callback: () => void) => void (onClose = callback),
    },
    {
      writeHead: (status: number, headers: Record<string, string>) => {
        response.status = status;
        response.headers = headers;
      },
      write: (chunk: string) => void (response.body += chunk),
      end: (chunk?: string | Buffer) => {
        response.body += chunk?.toString() ?? '';
        response.ended = true;
      },
    },
  );
  closers.push(() => onClose());
  return { response, close: () => onClose() };
}

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 400 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(condition()).toBe(true);
};

const handlerFor = (repo: string, web: string, runId?: string) =>
  createUiHandler({ repo, staticDir: web, pollMs: 5, ...(runId ? { runId } : {}) });

/** The server-sent events in a response, as [event, data]. */
const sent = (body: string) =>
  body.split('\n\n').filter(Boolean).map((block) => {
    const field = (name: string) => block.split('\n').find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
    return [field('event') ?? 'message', field('data') ?? ''] as const;
  });

describe('which run is shown (D70)', () => {
  it('is the newest, or the one named', () => {
    const { repo } = project();
    put(repo, `.relay/runs/${NEWER}/events.jsonl`, '');
    put(repo, '.relay/runs/99999999-without-a-log/other.txt', '');
    expect(findRun(repo)).toBe(NEWER);
    expect(findRun(repo, RUN)).toBe(RUN);
    expect(findRun(repo, 'nope')).toBeNull();
    expect(findRun(tempDir())).toBeNull();
  });
});

describe('the event stream (AC-35)', () => {
  it('sends the run, then every event, then new ones as they are written', async () => {
    const { repo, web, events } = project();
    const { response } = request(handlerFor(repo, web), '/api/events');
    expect(response.status).toBe(200);
    expect(response.headers['Content-Type']).toMatch(/text\/event-stream/);
    await until(() => sent(response.body).length >= 3);
    expect(sent(response.body)).toEqual([
      ['run', JSON.stringify({ runId: RUN, targetDir: repo })], ['message', line(1)], ['message', line(2)],
    ]);
    appendFileSync(events, `${line(3)}\n`);
    await until(() => sent(response.body).length === 4);
    expect(sent(response.body)[3]).toEqual(['message', line(3)]);
    expect(response.ended).toBe(false);
  });

  it('holds back a line until it is complete', async () => {
    const { repo, web, events } = project([line(1)]);
    const { response } = request(handlerFor(repo, web), '/api/events');
    await until(() => sent(response.body).length === 2);
    appendFileSync(events, '{"n":');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sent(response.body)).toHaveLength(2);
    appendFileSync(events, '2}\n');
    await until(() => sent(response.body).length === 3);
    expect(sent(response.body)[2]).toEqual(['message', line(2)]);
  });

  it('carries on where a reconnecting browser left off', async () => {
    const { repo, web } = project([line(1), line(2), line(3)]);
    const { response } = request(handlerFor(repo, web), '/api/events', { headers: { 'last-event-id': `${RUN}:2` } });
    await until(() => sent(response.body).length === 2);
    expect(sent(response.body).map((e) => e[1]).at(-1)).toBe(line(3));
    expect(response.body).toContain(`id: ${RUN}:3`);
  });

  it('starts over if the id is from another run, or the log got shorter', async () => {
    const { repo, web, events } = project([line(1), line(2)]);
    const { response } = request(handlerFor(repo, web), '/api/events', { headers: { 'last-event-id': 'other:1' } });
    await until(() => sent(response.body).length === 4);
    expect(sent(response.body)[0]![0]).toBe('reset');
    writeFileSync(events, `${line(9)}\n`);
    await until(() => sent(response.body).some((e) => e[0] === 'reset'));
    await until(() => sent(response.body).at(-1)![1] === line(9));
  });

  it('moves to a newer run when none was named, and stays on a named one (D70)', async () => {
    const { repo, web } = project();
    const following = request(handlerFor(repo, web), '/api/events');
    const pinned = request(handlerFor(repo, web, RUN), '/api/events');
    await until(() => sent(following.response.body).length === 3 && sent(pinned.response.body).length === 3);
    put(repo, `.relay/runs/${NEWER}/events.jsonl`, `${line(7)}\n`);
    await until(() => following.response.body.includes(line(7)));
    expect(following.response.body).toContain('event: reset');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pinned.response.body).not.toContain(line(7));
  });

  it('waits when there is no run yet', async () => {
    const repo = tempDir();
    const { web } = project();
    const { response } = request(handlerFor(repo, web), '/api/events');
    await until(() => sent(response.body).some((e) => e[0] === 'waiting'));
    put(repo, `.relay/runs/${RUN}/events.jsonl`, `${line(1)}\n`);
    await until(() => response.body.includes(line(1)));
  });

  it('stops reading once the browser goes away', async () => {
    const { repo, web, events } = project();
    const { response, close } = request(handlerFor(repo, web), '/api/events');
    await until(() => sent(response.body).length === 3);
    close();
    appendFileSync(events, `${line(3)}\n`);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sent(response.body)).toHaveLength(3);
  });
});

describe('what is served (D71)', () => {
  const get = (url: string, options?: Options) => {
    const { repo, web } = project();
    return request(handlerFor(repo, web), url, options).response;
  };

  it('serves the page and its files, with safe headers', () => {
    const page = get('/');
    expect(page).toMatchObject({ status: 200, ended: true });
    expect(page.body).toContain('id="root"');
    expect(page.headers['Content-Security-Policy']).toMatch(/default-src 'self'/);
    expect(page.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(get('/assets/app-1a2b.js').headers['Content-Type']).toMatch(/javascript/);
  });

  it('serves a diff of the shown run', () => {
    expect(get('/api/diff/builder-T1-1.patch').body).toBe('the patch');
    expect(get(`/api/diff/builder-T1-1.patch?run=${RUN}`).body).toBe('the patch');
    expect(get('/api/diff/builder-T9-1.patch').status).toBe(404);
  });

  it.each([
    '/api/diff/../spec.md',
    '/api/diff/..%2Fspec.md',
    '/api/diff/%2e%2e%2ftranscripts%2fbuilder-T1-1.jsonl',
    '/api/diff/builder-T1-1.patch?run=../..',
    '/api/diff/..\\..\\secret.txt',
    '/assets/../index.html/../../secret.txt',
    '/assets/..%5C..%5Csecret.txt',
    '/transcripts/builder-T1-1.jsonl',
    `/.relay/runs/${RUN}/events.jsonl`,
    '/secret.txt',
    '/%',
  ])('serves nothing for %s', (url) => {
    const response = get(url);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.body).not.toMatch(/secret/);
  });

  it.each(['evil.example', 'evil.example:4317', '127.0.0.1.evil.example', ''])(
    'refuses the Host "%s", which a web page elsewhere could use',
    (host) => {
      for (const url of ['/', '/api/events', '/api/diff/builder-T1-1.patch']) {
        const response = get(url, { headers: { host } });
        expect(response.status, url).toBe(403);
        expect(response.body).not.toMatch(/patch|root/);
      }
    },
  );

  it('allows localhost, takes only GET, and never allows another origin', () => {
    expect(get('/', { headers: { host: 'localhost:5000' } }).status).toBe(200);
    expect(get('/', { method: 'POST' }).status).toBe(405);
    for (const url of ['/', '/api/diff/builder-T1-1.patch']) {
      expect(Object.keys(get(url).headers).join()).not.toMatch(/access-control/i);
    }
  });
});

describe('relay ui', () => {
  function cli(cwd: string, relayRoot = REPO_ROOT) {
    const output: string[] = [];
    const started: UiOptions[] = [];
    const io: CliIo = {
      cwd,
      relayRoot,
      out: (text) => void output.push(text),
      ask: async () => '',
      ui: async (options) => void started.push(options),
    };
    return { io, started, text: () => output.join('\n') };
  }
  const built = () => {
    const root = tempDir();
    put(root, 'packages/dashboard/dist/index.html', '<!doctype html>');
    return root;
  };

  it('serves the dashboard for the repo, opening the browser', async () => {
    const { repo } = project();
    const root = built();
    const run = cli(repo, root);
    expect(await main(['ui'], run.io)).toBe(0);
    expect(run.started).toEqual([
      { repo, staticDir: join(root, 'packages', 'dashboard', 'dist'), port: 4317, open: true },
    ]);
  });

  it('takes a run ID, a port and --no-open', async () => {
    const { repo } = project();
    const run = cli(tempDir(), built());
    expect(await main(['ui', RUN, '--repo', repo, '--port', '5000', '--no-open'], run.io)).toBe(0);
    expect(run.started[0]).toMatchObject({ repo, runId: RUN, port: 5000, open: false });
  });

  it.each([
    [['ui', 'no-such-run'], /No run no-such-run/],
    [['ui', '../x'], /run ID/],
    [['ui', '--port', 'abc'], /port/i],
    [['ui', '--port', '70000'], /port/i],
    [['ui', '--demo'], /ui/],
  ])('%j fails clearly', async (argv, message) => {
    const run = cli(project().repo, built());
    expect(await main(argv, run.io)).toBe(1);
    expect(run.text()).toMatch(message);
    expect(run.started).toEqual([]);
  });

  it('says to build first if the dashboard has not been built', async () => {
    const run = cli(project().repo, tempDir());
    expect(await main(['ui'], run.io)).toBe(1);
    expect(run.text()).toMatch(/npm run build/);
  });
});
