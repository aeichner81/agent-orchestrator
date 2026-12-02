// The default runner: headless `claude -p` with the operator's own sign-in (AC-34, D1).
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encodeGuardConfig } from '../../guard/hook.js';
import type { AgentCall, Runner, RunnerEvent } from '../types.js';
import { buildArgs } from './args.js';
import { StreamParser } from './parse.js';
import { nodeSpawner, type Spawner } from './process.js';

/** The version the guard was checked against. An older one might ignore onFailure. */
export const MIN_CLI_VERSION = '2.1.328';

// Needed to find the operator's sign-in and shell. Everything else named ANTHROPIC_ or CLAUDE
// is removed, so that no API key or host setting reaches an agent (D41).
const KEPT = new Set(['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_GIT_BASH_PATH']);

export function cleanEnv(env: Record<string, string | undefined>) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => KEPT.has(name) || !/^(ANTHROPIC|CLAUDE)/i.test(name)),
  );
}

function isOlder(version: string, minimum: string): boolean {
  const a = version.split('.').map(Number);
  const b = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

export interface ClaudeCodeRunnerOptions {
  /** The built guard hook, guard/hook-main.js. */
  hookScript: string;
  spawn?: Spawner;
  env?: Record<string, string | undefined>;
}

export class ClaudeCodeRunner implements Runner {
  private readonly spawn: Spawner;
  private readonly env: Record<string, string | undefined>;

  constructor(private readonly options: ClaudeCodeRunnerOptions) {
    this.spawn = options.spawn ?? nodeSpawner;
    this.env = cleanEnv(options.env ?? process.env);
  }

  async *run(call: AgentCall, signal: AbortSignal): AsyncIterable<RunnerEvent> {
    signal.throwIfAborted();
    const promptDir = join(call.runDir, 'prompts');
    const systemPromptFile = join(promptDir, `${call.role}.md`);
    await mkdir(promptDir, { recursive: true });
    await writeFile(systemPromptFile, call.definition.systemPrompt, 'utf8');

    const args = buildArgs(call, { hookScript: this.options.hookScript, systemPromptFile });
    signal.throwIfAborted();
    const child = this.spawn('claude', args, { cwd: call.cwd, env: this.env });
    const stop = () => child.kill();
    signal.addEventListener('abort', stop, { once: true });
    const parser = new StreamParser(call.role);
    let ended = false;
    try {
      child.send(call.prompt);
      let buffered = '';
      for await (const chunk of child.stdout) {
        buffered += chunk.toString();
        let newline: number;
        while ((newline = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          if (line.trim()) call.transcript?.(line.replace(/\r$/, ''));
          yield* parser.push(line);
          signal.throwIfAborted();
          if (parser.failure) throw parser.failure;
        }
      }
      if (buffered.trim()) call.transcript?.(buffered);
      if (buffered) yield* parser.push(buffered);
      const { exitCode, stderr } = await child.done();
      ended = true;
      signal.throwIfAborted();
      parser.end(exitCode, stderr);
    } finally {
      signal.removeEventListener('abort', stop);
      if (!ended) child.kill();
    }
  }

  private async capture(command: string, args: string[], cwd: string, input = '') {
    const child = this.spawn(command, args, { cwd, env: this.env });
    child.send(input);
    let stdout = '';
    for await (const chunk of child.stdout) stdout += chunk.toString();
    return { stdout, ...(await child.done()) };
  }

  /** Everything that must be true before the first agent call. */
  async preflight(cwd: string): Promise<{ cliVersion: string }> {
    const reported = await this.capture('claude', ['--version'], cwd);
    const cliVersion = /\d+\.\d+\.\d+/.exec(reported.stdout)?.[0];
    if (!cliVersion || isOlder(cliVersion, MIN_CLI_VERSION)) {
      throw new Error(
        `Relay needs Claude Code ${MIN_CLI_VERSION} or later, found ${cliVersion ?? 'none'}. Run: claude update`,
      );
    }

    const auth = await this.capture('claude', ['auth', 'status'], cwd);
    let status: { loggedIn?: unknown; authMethod?: unknown } = {};
    try {
      status = JSON.parse(auth.stdout) as typeof status;
    } catch {
      // Treated as signed out.
    }
    if (status.loggedIn !== true) throw new Error('Claude Code is not signed in. Run "claude" and sign in.');
    if (/api.?key/i.test(String(status.authMethod))) {
      throw new Error('Claude Code is signed in with an API key. Sign in with your Claude subscription instead (D1).');
    }

    await this.probeGuard(cwd);
    return { cliVersion };
  }

  /** Runs the real hook once, to be sure it starts and blocks. */
  private async probeGuard(cwd: string): Promise<void> {
    const { hookScript } = this.options;
    if (!existsSync(hookScript)) {
      throw new Error(`The guard hook was not found at ${hookScript}. Run: npm run build`);
    }
    const config = encodeGuardConfig({ role: 'builder', root: cwd, protectedPaths: [], testPaths: [], testCommand: '' });
    const probe = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push' } });
    const result = await this.capture(process.execPath, [hookScript, config], cwd, probe);
    if (result.exitCode !== 0 || !result.stdout.includes('"deny"')) {
      throw new Error(`The guard did not block a test call, so Relay won't start. ${result.stderr.trim()}`);
    }
  }
}
