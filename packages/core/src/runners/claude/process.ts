import { spawn } from 'node:child_process';

export interface RunningProcess {
  /** Writes the whole input and closes it. */
  send(input: string): void;
  stdout: AsyncIterable<string | Buffer>;
  /** Resolves when the process has ended. Rejects if it couldn't be started. */
  done(): Promise<{ exitCode: number | null; stderr: string }>;
  /** Stops the process and everything it started. */
  kill(): void;
}

export type Spawner = (
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string | undefined> },
) => RunningProcess;

/** No shell is involved, so spaces and quotes in arguments need no escaping. */
export const nodeSpawner: Spawner = (command, args, options) => {
  const windows = process.platform === 'win32';
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env as NodeJS.ProcessEnv,
    windowsHide: true,
    // On POSIX a group of its own lets kill() reach the commands the agent started.
    detached: !windows,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr = (stderr + text).slice(-4000);
  });
  child.stdout.setEncoding('utf8');
  child.stdin.on('error', () => {});
  const ended = new Promise<{ exitCode: number | null; stderr: string }>((resolve, reject) => {
    child.on('error', (error) => {
      reject(new Error(`${command} could not be started: ${error.message}`, { cause: error }));
      child.stdout.destroy();
    });
    child.on('close', (exitCode) => resolve({ exitCode, stderr }));
  });
  ended.catch(() => {});

  return {
    send: (input) => child.stdin.end(input),
    stdout: child.stdout,
    done: () => ended,
    kill: () => {
      if (child.pid === undefined || child.exitCode !== null) return;
      if (windows) {
        spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true })
          .on('error', () => child.kill());
        return;
      }
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    },
  };
};
