// Stands in for the `claude` process, so that no test ever starts one (AC-9).
import type { Spawner } from '../../src/index.js';

export interface Spawned {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  stdin: string;
  killed: boolean;
}

export interface Reply {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  /** Stays running after its output, until it is killed. */
  hang?: boolean;
}

export function fakeSpawner(reply: (spawned: Spawned) => Reply) {
  const processes: Spawned[] = [];
  const spawn: Spawner = (command, args, options) => {
    const record: Spawned = {
      command, args, cwd: options.cwd, env: options.env, stdin: '', killed: false,
    };
    processes.push(record);
    let release: () => void = () => {};
    const killed = new Promise<void>((resolve) => (release = resolve));
    let planned: Reply | null = null;
    const plan = () => (planned ??= reply(record));

    async function* stdout() {
      const text = plan().stdout ?? '';
      // Split mid-line, as a real pipe can.
      for (let i = 0; i < text.length; i += 97) yield text.slice(i, i + 97);
      if (plan().hang) await killed;
    }

    return {
      send: (input: string) => {
        record.stdin += input;
      },
      stdout: stdout(),
      done: async () => {
        if (plan().hang) await killed;
        return { exitCode: record.killed ? null : (plan().exitCode ?? 0), stderr: plan().stderr ?? '' };
      },
      kill: () => {
        record.killed = true;
        release();
      },
    };
  };
  return { spawn, processes };
}
