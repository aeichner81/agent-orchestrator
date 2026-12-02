// What a real run is made of: the Claude runner and the target's own Git.
import { join } from 'node:path';
import {
  ClaudeCodeRunner, GitWorkspace, NodeProjectChecks, type ProjectChecks, type Runner, type Workspace,
} from '@agent-relay/core';
import type { CliIo } from './prompts.js';

export interface RealAgents {
  runner: Runner & { preflight(cwd: string): Promise<{ cliVersion: string }> };
  workspace: Workspace;
  checks: ProjectChecks;
}

export function createRealAgents(io: CliIo): RealAgents {
  const hookScript = join(io.relayRoot, 'packages', 'core', 'dist', 'guard', 'hook-main.js');
  return {
    runner: new ClaudeCodeRunner({ hookScript, ...(io.env ? { env: io.env } : {}) }),
    workspace: new GitWorkspace(),
    checks: new NodeProjectChecks(io.env ? { env: io.env } : {}),
  };
}

const BILLING = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
];

/** Notes shown before a real run starts. Values are never printed. */
export function realRunNotes(env: Record<string, string | undefined>): string[] {
  const removed = BILLING.filter((name) => env[name]);
  return [
    'Agent Relay: real agents through headless Claude Code, on your own sign-in.',
    'The guard blocks dangerous commands, but it is not a sandbox: tests the Builder writes can',
    'run any code. Relay also runs your build and test commands on each merge, outside the guard.',
    'Use a throwaway target repo. Costs are estimates of equivalent API cost.',
    ...(removed.length > 0
      ? [`${removed.join(', ')} removed from the agents' environment, so nothing bills per token.`]
      : []),
  ];
}
