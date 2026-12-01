// The real terminal. Loaded by bin/relay.js.
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { main } from './main.js';

const interrupt = new AbortController();
// The first Ctrl+C stops the agents and leaves the run resumable. A second one quits at once.
const onInterrupt = () => {
  if (interrupt.signal.aborted) process.exit(130);
  interrupt.abort();
};
process.on('SIGINT', onInterrupt);

process.exitCode = await main(process.argv.slice(2), {
  cwd: process.cwd(),
  // packages/cli/dist/bin.js is three folders below Relay's root.
  relayRoot: fileURLToPath(new URL('../../../', import.meta.url)),
  out: (line) => console.log(line),
  signal: interrupt.signal,
  async ask(prompt, signal) {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    // While a prompt is open, Ctrl+C arrives here and not on the process.
    terminal.on('SIGINT', onInterrupt);
    try {
      return await terminal.question(prompt, signal ? { signal } : {});
    } finally {
      terminal.close();
    }
  },
});
process.off('SIGINT', onInterrupt);
