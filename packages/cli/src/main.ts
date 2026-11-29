import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { NodeStore, startRun, type RunResult } from '@agent-relay/core';
import { demoSpecPath, loadDemo } from './demo.js';
import type { CliIo } from './prompts.js';

const USAGE = `Usage:
  relay run --demo [--repo <folder>] [--spec <file>]

  --demo          Run with scripted agents. No API calls, and nothing to answer.
  --repo <folder> The target folder. Defaults to the current folder.
  --spec <file>   The spec. In demo mode it defaults to the tip calculator sample.
  --help          Show this help.

Real runs arrive in Phase 2, "relay resume" in Phase 4 and "relay ui" in Phase 5.`;

const LATER: Record<string, string> = {
  resume: '"relay resume" arrives in Phase 4.',
  ui: '"relay ui" arrives in Phase 5.',
};

function isFolder(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function report(io: CliIo, result: RunResult): number {
  const { state, outcome } = result;
  io.out(`\nRun ${result.runId}: ${outcome}`);
  if (state.message) io.out(state.message);
  if (!state.planning.graph && state.planning.errors.length > 0) {
    io.out(`The last plan was rejected:\n${state.planning.errors.join('\n')}`);
  }
  io.out(`Events: ${join(result.runDir, 'events.jsonl')}`);
  io.out(`Report: ${join(result.runDir, 'REPORT.md')}`);
  if (outcome === 'paused') return 2;
  return outcome === 'completed' || outcome === 'rejected' ? 0 : 1;
}

async function run(argv: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      demo: { type: 'boolean' },
      repo: { type: 'string' },
      spec: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, ...extra] = positionals;
  if (values.help || !command) {
    io.out(USAGE);
    return 0;
  }
  const later = LATER[command];
  if (later) throw new Error(later);
  if (command !== 'run') throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
  if (extra.length > 0) throw new Error(`Unexpected argument: ${extra[0]}\n\n${USAGE}`);
  if (!values.demo) throw new Error('Real runs arrive in Phase 2. For now, use: relay run --demo');

  const targetDir = resolve(io.cwd, values.repo ?? '.');
  if (!isFolder(targetDir)) throw new Error(`The target is not a folder: ${targetDir}`);
  const specPath = values.spec ? resolve(io.cwd, values.spec) : demoSpecPath(io.relayRoot);

  io.out('Agent Relay demo: scripted agents, no API calls. Costs shown are made-up estimates.');
  const { runner, operator } = loadDemo(io);
  const result = await startRun(
    { specPath, targetDir, demo: true },
    { relayRoot: io.relayRoot, runner, operator, store: new NodeStore() },
  );
  return report(io, result);
}

/** Returns the exit code: 0 for success, 1 for a problem and 2 for a paused run. */
export async function main(argv: string[], io: CliIo): Promise<number> {
  try {
    return await run(argv, io);
  } catch (error) {
    io.out(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
