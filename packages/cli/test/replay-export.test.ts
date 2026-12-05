// AC-41, D76, D78: a run is copied for publishing, with the operator's folders stripped out.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseEventLog } from '@agent-relay/core/browser';
import { put, removeTempDirs, REPO_ROOT, tempDir } from '../../core/test/support/tmp.js';
import { exportRun, stripPaths } from '../src/replay/export.js';

afterAll(removeTempDirs);

const RUN = '20260101-000000-aaaa';
// The fixture was recorded with this Windows target.
const log = readFileSync(join(REPO_ROOT, 'packages/dashboard/test/fixtures/rework.jsonl'), 'utf8').replaceAll('\r\n', '\n');

function setUp(events = log) {
  const repo = tempDir();
  const run = `.relay/runs/${RUN}`;
  put(repo, `${run}/events.jsonl`, events);
  put(repo, `${run}/diffs/builder-T1-1.patch`, `+// ${join(repo, 'src', 'a.js')}\n+// D:/work/target/b.js\n`);
  put(repo, `${run}/transcripts/builder-T1-1.jsonl`, 'private transcript');
  put(repo, `${run}/run.json`, '{}');
  const outDir = join(tempDir(), 'replay');
  put(outDir, 'diffs/old-T9-1.patch', 'from an earlier export');
  return { repo, outDir, relayRoot: tempDir(), homeDir: tempDir() };
}

describe('stripping paths', () => {
  const folders = [
    { path: '/Users/ann/My Projects/tip', as: '/target' },
    { path: 'C:\\Users\\Ann Lee', as: '/home' },
    { path: '/Users/ann', as: '/home' },
  ];

  it('replaces both slash styles, and the longest folder first', () => {
    expect(stripPaths('read /Users/ann/My Projects/tip/src/a.js', folders)).toBe('read /target/src/a.js');
    expect(stripPaths('C:/Users/Ann Lee/x and C:\\Users\\Ann Lee\\y', folders)).toBe('/home/x and /home\\y');
    expect(stripPaths('cd /Users/ann', folders)).toBe('cd /home');
    expect(stripPaths('{"cwd":"C:\\\\Users\\\\Ann Lee"}', folders)).toBe('{"cwd":"/home"}');
  });

  it('replaces a path that a summary cut short', () => {
    expect(stripPaths('cat /Users/ann/My Pro…', folders)).toBe('cat /target…');
    expect(stripPaths('cat /Users/an…', folders)).toBe('cat /home…');
    expect(stripPaths('and so on…', folders)).toBe('and so on…');
  });

  it('leaves a folder that only starts the same', () => {
    expect(stripPaths('/Users/annabel/x', folders)).toBe('/Users/annabel/x');
  });
});

describe('exporting a run (AC-41)', () => {
  it('writes a log that still reads, with no local folder in it', () => {
    const options = setUp();
    exportRun({ ...options, runId: RUN });
    const text = readFileSync(join(options.outDir, 'events.jsonl'), 'utf8');
    const { events } = parseEventLog(text);
    expect(events).toHaveLength(parseEventLog(log).events.length);
    expect(events[0]).toMatchObject({ payload: { targetDir: '/target' } });
    expect(text).not.toContain('work');
    const patch = readFileSync(join(options.outDir, 'diffs', 'builder-T1-1.patch'), 'utf8');
    expect(patch).not.toContain(options.repo);
    expect(patch).toContain('/target/b.js');
  });

  it('copies only the log and the diffs, replacing an earlier export', () => {
    const options = setUp();
    exportRun({ ...options, runId: RUN });
    expect(readdirSync(options.outDir).sort()).toEqual(['diffs', 'events.jsonl']);
    expect(readdirSync(join(options.outDir, 'diffs'))).toEqual(['builder-T1-1.patch']);
  });

  it('reports lines that still name the user', () => {
    const options = setUp();
    put(options.repo, `.relay/runs/${RUN}/diffs/builder-T1-1.patch`, '+// by zelda\n');
    const { mentions } = exportRun({ ...options, userName: 'zelda', runId: RUN });
    expect(mentions).toEqual(['diffs/builder-T1-1.patch:1']);
  });

  it.each(['../x', 'no-such-run'])('refuses the run ID %s and keeps the earlier export', (runId) => {
    const options = setUp();
    expect(() => exportRun({ ...options, runId })).toThrow(/No run/);
    expect(existsSync(join(options.outDir, 'diffs', 'old-T9-1.patch'))).toBe(true);
  });

  it('refuses a corrupt log and keeps the earlier export', () => {
    const options = setUp('not json\n');
    expect(() => exportRun({ ...options, runId: RUN })).toThrow(/line 1/);
    expect(existsSync(join(options.outDir, 'diffs', 'old-T9-1.patch'))).toBe(true);
  });
});

describe('npm run build:replay', () => {
  // On Windows, npm escapes the arguments twice when a script's first command is a .cmd shim, such
  // as a package's own binary. A --repo with spaces then reaches the script as ^" garbage.
  it('starts with node, so a folder with spaces arrives unchanged (AC-41)', () => {
    const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    expect(scripts['build:replay']).toMatch(/^node /);
  });
});
