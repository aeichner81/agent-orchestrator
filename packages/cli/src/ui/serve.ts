// The only part that opens a socket: on this machine only (D71).
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { CliIo, UiOptions } from '../prompts.js';
import { createUiHandler } from './handler.js';

function openBrowser(url: string): void {
  const [command, args] =
    process.platform === 'win32'
      ? ['cmd.exe', ['/d', '/s', '/c', 'start', '""', url]]
      : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(command as string, args as string[], { stdio: 'ignore', windowsHide: true, detached: true })
    // The address is printed too, so failing to open a browser is not an error.
    .on('error', () => {})
    .unref();
}

/** Serves until Ctrl+C. */
export async function serveUi(options: UiOptions, io: CliIo): Promise<void> {
  const handler = createUiHandler(options);
  const server = createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) =>
      reject(error.code === 'EADDRINUSE' ? new Error(`Port ${options.port} is in use. Try --port.`) : error));
    server.listen(options.port, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${options.port}/`;
  io.out(`Dashboard: ${url}\nPress Ctrl+C to stop it.`);
  if (options.open) openBrowser(url);
  await new Promise<void>((resolve) => {
    if (io.signal?.aborted) return resolve();
    io.signal?.addEventListener('abort', () => resolve(), { once: true });
  });
  server.closeAllConnections();
  server.close();
}
