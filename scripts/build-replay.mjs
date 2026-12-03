// npm run build:replay -- [<run-id>] [--repo <folder>]   (AC-41, D78)
// With a run ID, that run is exported to fixtures/replay first. Then the static site is built
// from whatever is there, into packages/dashboard/dist-replay.
import { cpSync, existsSync, renameSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const dashboard = join(root, 'packages', 'dashboard');
const recording = join(root, 'fixtures', 'replay');
const site = join(dashboard, 'dist-replay');

const { values, positionals } = parseArgs({ options: { repo: { type: 'string' } }, allowPositionals: true });
if (positionals.length > 1) throw new Error('Give one run ID at most');

if (positionals[0]) {
  const { exportRun } = await import('../packages/cli/dist/replay/export.js');
  const result = exportRun({
    // npm runs scripts from Relay's folder, so a relative --repo is from where npm was called.
    repo: resolve(process.env.INIT_CWD ?? process.cwd(), values.repo ?? '.'),
    runId: positionals[0],
    outDir: recording,
    relayRoot: root,
    homeDir: homedir(),
    userName: userInfo().username,
  });
  console.log(`Exported ${result.events} events and ${result.diffs} diffs to ${recording}`);
  if (result.mentions.length > 0) {
    console.log(`WARNING: your user name is still in:\n  ${result.mentions.join('\n  ')}`);
  }
  console.log('Local folders were replaced. Read these files before you commit them: they are public.');
}

if (!existsSync(join(recording, 'events.jsonl'))) {
  throw new Error('There is no recorded run in fixtures/replay. Give a run ID: npm run build:replay -- <run-id> --repo <folder>');
}

await build({
  root: dashboard,
  configFile: join(dashboard, 'vite.config.ts'),
  // Relative, so the site works from any folder, as on GitHub Pages.
  base: './',
  build: { outDir: site, emptyOutDir: true, rollupOptions: { input: join(dashboard, 'replay.html') } },
});
renameSync(join(site, 'replay.html'), join(site, 'index.html'));
cpSync(recording, join(site, 'run'), { recursive: true });
console.log(`Replay site: ${site}`);
