// The real terminal. Loaded by bin/relay.js.
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { main } from './main.js';

process.exitCode = await main(process.argv.slice(2), {
  cwd: process.cwd(),
  // packages/cli/dist/bin.js is three folders below Relay's root.
  relayRoot: fileURLToPath(new URL('../../../', import.meta.url)),
  out: (line) => console.log(line),
  async ask(prompt) {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await terminal.question(prompt);
    } finally {
      terminal.close();
    }
  },
});
