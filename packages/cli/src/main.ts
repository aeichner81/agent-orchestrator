import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  InterruptedError, loadConfig, NodeStore, readRunState, resumeRun, runDirOf, startRun,
  type EngineDeps, type RunResult,
} from '@agent-relay/core';
import { demoSpecPath, loadDemo } from './demo.js';
import { progressLine } from './progress.js';
import { createPromptOperator, type CliIo } from './prompts.js';
import { createRealAgents, realRunNotes } from './real.js';
import { findRun, RUN_ID } from './ui/runs.js';
import { serveUi } from './ui/serve.js';

const USAGE = `Usage:
  relay run --spec <file> [--repo <folder>] [--first-task]
  relay run --demo [--repo <folder>] [--spec <file>]
  relay resume <run-id> [--repo <folder>]
  relay ui [run-id] [--repo <folder>] [--port <n>] [--no-open]

  --spec <file>   The spec. In demo mode it defaults to the tip calculator sample.
  --repo <folder> The target Git repository. Defaults to the current folder.
  --first-task    A cheap trial: build one task, then stop before it is tested or reviewed.
  --demo          Run with scripted agents. No API calls, and nothing to answer.
  --port <n>      The dashboard's port. Default 4317.
  --no-open       Don't open the browser for the dashboard.
  --help          Show this help.

A real run uses Claude Code on your own sign-in. Each task is built, tested and reviewed in
its own worktree, then merged into relay/integration. Relay never merges into your main branch
and never pushes: at the end it shows the merge command.

"relay ui" shows a run live in your browser. Without a run ID it follows the newest one.`;

function isFolder(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

const resumeCommand = (runId: string, targetDir: string) =>
  `relay resume ${runId} --repo "${targetDir}"`;

function report(io: CliIo, result: RunResult): number {
  const { state, outcome } = result;
  io.out(`\nRun ${result.runId}: ${outcome}`);
  if (state.message) io.out(state.message);
  if (!state.planning.graph && state.planning.errors.length > 0) {
    io.out(`The last plan was rejected:\n${state.planning.errors.join('\n')}`);
  }
  io.out(`Events: ${join(result.runDir, 'events.jsonl')}`);
  io.out(`Report: ${join(result.runDir, 'REPORT.md')}`);
  if (outcome === 'paused') {
    io.out(`To carry on: ${resumeCommand(result.runId, state.targetDir)}`);
    return 2;
  }
  return ['completed', 'rejected', 'built_one_task'].includes(outcome) ? 0 : 1;
}

/** Runs the engine, turning Ctrl+C into a message about how to resume. */
async function drive(io: CliIo, targetDir: string, run: () => Promise<RunResult>): Promise<number> {
  try {
    return report(io, await run());
  } catch (error) {
    if (!(error instanceof InterruptedError)) throw error;
    io.out(`\nInterrupted. To carry on: ${resumeCommand(error.runId, targetDir)}`);
    return 2;
  }
}

const baseDeps = (io: CliIo) => ({
  relayRoot: io.relayRoot,
  store: new NodeStore(),
  ...(io.signal ? { signal: io.signal } : {}),
});

function demoDeps(io: CliIo): EngineDeps {
  return { ...baseDeps(io), ...loadDemo(io) };
}

/** Builds the real agents and checks everything that must be true before they are used. */
async function realDeps(io: CliIo, targetDir: string) {
  for (const line of realRunNotes(io.env ?? process.env)) io.out(line);
  const { runner, workspace, checks } = (io.real ?? createRealAgents)(io);
  const { cliVersion } = await runner.preflight(targetDir);
  const deps: EngineDeps = {
    ...baseDeps(io),
    runner,
    workspace,
    checks,
    operator: createPromptOperator(io),
    onEvent: (event) => {
      const line = progressLine(event);
      if (line !== null) io.out(line);
    },
  };
  return { deps, cliVersion };
}

function checkRunner(runner: string): void {
  if (runner === 'sdk') throw new Error('The Agent SDK runner arrives in a later phase. Remove "runner" to use Claude Code.');
  if (runner === 'fake') throw new Error('The scripted runner works only with --demo.');
}

interface Options {
  demo?: boolean;
  spec?: string;
  'first-task'?: boolean;
}

async function start(io: CliIo, targetDir: string, options: Options): Promise<number> {
  if (options.demo && options['first-task']) throw new Error('--first-task is for real runs, not --demo.');
  if (options.demo) {
    const specPath = options.spec ? resolve(io.cwd, options.spec) : demoSpecPath(io.relayRoot);
    io.out('Agent Relay demo: scripted agents, no API calls. Costs shown are made-up estimates.');
    const deps = demoDeps(io);
    return drive(io, targetDir, () => startRun({ specPath, targetDir, demo: true }, deps));
  }
  if (!options.spec) throw new Error(`A real run needs --spec <file>, or use --demo.\n\n${USAGE}`);
  const specPath = resolve(io.cwd, options.spec);
  if (!statSync(specPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Spec not found: ${specPath}`);
  }
  checkRunner(loadConfig({ relayRoot: io.relayRoot, targetDir }).runner);
  const { deps, cliVersion } = await realDeps(io, targetDir);
  return drive(io, targetDir, () =>
    startRun({ specPath, targetDir, scope: options['first-task'] ? 'first_task' : 'all', cliVersion }, deps),
  );
}

async function resume(io: CliIo, targetDir: string, runId: string): Promise<number> {
  // The ID becomes a folder name, so it can't be allowed to lead anywhere else.
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new Error(`That is not a run ID: ${runId}`);
  const state = await readRunState(new NodeStore(), runDirOf(targetDir, runId));
  const deps = state.demo ? demoDeps(io) : (await realDeps(io, targetDir)).deps;
  return drive(io, targetDir, () => resumeRun({ targetDir, runId }, deps));
}

interface UiArgs {
  runId: string | undefined;
  port: string | undefined;
  open: boolean;
}

async function ui(io: CliIo, targetDir: string, args: UiArgs): Promise<number> {
  const { runId } = args;
  if (runId !== undefined && !RUN_ID.test(runId)) throw new Error(`That is not a run ID: ${runId}`);
  if (runId !== undefined && !findRun(targetDir, runId)) throw new Error(`No run ${runId} in ${targetDir}`);
  const port = args.port === undefined ? 4317 : Number(args.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`That is not a port: ${args.port}`);
  const staticDir = join(io.relayRoot, 'packages', 'dashboard', 'dist');
  if (!existsSync(join(staticDir, 'index.html'))) throw new Error('The dashboard is not built. Run: npm run build');
  await (io.ui ?? serveUi)(
    { repo: targetDir, ...(runId ? { runId } : {}), staticDir, port, open: args.open },
    io,
  );
  return 0;
}

async function run(argv: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      demo: { type: 'boolean' },
      repo: { type: 'string' },
      spec: { type: 'string' },
      'first-task': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      port: { type: 'string' },
      'no-open': { type: 'boolean' },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    io.out(USAGE);
    return 0;
  }
  if (command !== 'run' && command !== 'resume' && command !== 'ui') {
    throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
  }
  if (command === 'ui') {
    if (values.demo || values.spec || values['first-task']) {
      throw new Error('"relay ui" takes a run ID, --repo, --port and --no-open.');
    }
    const [wanted, ...extra] = rest;
    if (extra.length > 0) throw new Error(`Unexpected argument: ${extra[0]}`);
    const repo = resolve(io.cwd, values.repo ?? '.');
    if (!isFolder(repo)) throw new Error(`The target is not a folder: ${repo}`);
    return ui(io, repo, { runId: wanted, port: values.port, open: !values['no-open'] });
  }
  if (values.port || values['no-open']) throw new Error('--port and --no-open are for "relay ui".');
  const runId = command === 'resume' ? rest.shift() : undefined;
  if (command === 'resume' && !runId) throw new Error(`"relay resume" needs a run ID.\n\n${USAGE}`);
  if (rest.length > 0) throw new Error(`Unexpected argument: ${rest[0]}\n\n${USAGE}`);
  if (runId && (values.demo || values.spec || values['first-task'])) {
    throw new Error('"relay resume" takes only --repo. A run keeps the spec it started with.');
  }

  const targetDir = resolve(io.cwd, values.repo ?? '.');
  if (!isFolder(targetDir)) throw new Error(`The target is not a folder: ${targetDir}`);
  return runId ? resume(io, targetDir, runId) : start(io, targetDir, values);
}

/** Returns the exit code: 0 for success, 1 for a problem and 2 for a run that can be resumed. */
export async function main(argv: string[], io: CliIo): Promise<number> {
  try {
    return await run(argv, io);
  } catch (error) {
    io.out(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
