// The checks Relay runs itself on a merged result (D63). This runs code the agents wrote, outside
// the guard, just as the Tester's test command does.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type RelayConfig } from '../config/config.js';
import { nodeSpawner, type Spawner } from '../runners/claude/process.js';
import { cleanEnv } from '../runners/claude/runner.js';

export interface CheckResult {
  ok: boolean;
  /** The end of what the commands printed, or a short note. */
  output: string;
}

export interface ProjectChecks {
  run(dir: string, commands: RelayConfig['commands'], signal?: AbortSignal): Promise<CheckResult>;
}

const TIMEOUT_MS = 10 * 60_000;
const OUTPUT_CHARS = 4000;

export interface NodeProjectChecksOptions {
  spawn?: Spawner;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
}

async function hasBuildScript(dir: string): Promise<boolean> {
  try {
    const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { scripts?: { build?: unknown } };
    return typeof manifest.scripts?.build === 'string';
  } catch {
    return false;
  }
}

export class NodeProjectChecks implements ProjectChecks {
  private readonly spawn: Spawner;
  private readonly env: Record<string, string | undefined>;

  constructor(private readonly options: NodeProjectChecksOptions = {}) {
    this.spawn = options.spawn ?? nodeSpawner;
    this.env = cleanEnv(options.env ?? process.env);
  }

  async run(dir: string, commands: RelayConfig['commands'], signal?: AbortSignal): Promise<CheckResult> {
    if (!commands.test.trim()) return { ok: false, output: 'There is no test command to check the merge with' };
    const notes: string[] = [];
    for (const command of [commands.build, commands.test]) {
      if (!command.trim()) continue;
      if (command === commands.build && command === DEFAULT_CONFIG.commands.build && !(await hasBuildScript(dir))) {
        notes.push('The build was skipped: package.json has no build script.');
        continue;
      }
      const problem = await this.execute(dir, command, signal);
      if (problem !== null) return { ok: false, output: problem };
      notes.push(`${command} passed.`);
    }
    return { ok: true, output: notes.join(' ') };
  }

  /** Null if the command succeeded, or what went wrong. */
  private async execute(dir: string, command: string, signal?: AbortSignal): Promise<string | null> {
    signal?.throwIfAborted();
    const windows = (this.options.platform ?? process.platform) === 'win32';
    const [shell, flags] = windows ? ['cmd.exe', ['/d', '/s', '/c']] : ['sh', ['-c']];
    const child = this.spawn(shell as string, [...(flags as string[]), command], { cwd: dir, env: this.env });
    const limit = this.options.timeoutMs ?? TIMEOUT_MS;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, limit);
    const stop = () => child.kill();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      child.send('');
      let stdout = '';
      for await (const chunk of child.stdout) stdout = (stdout + chunk.toString()).slice(-OUTPUT_CHARS);
      const { exitCode, stderr } = await child.done();
      signal?.throwIfAborted();
      if (timedOut) return `${command} took longer than ${Math.round(limit / 1000)} seconds and was stopped`;
      if (exitCode === 0) return null;
      const tail = [stdout, stderr].map((text) => text.trim()).filter(Boolean).join('\n').slice(-OUTPUT_CHARS);
      return `${command} failed (exit code ${exitCode ?? 'none'})\n${tail}`;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
  }
}
