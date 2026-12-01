// Run by Claude Code as: node hook-main.js <config>, with the tool call on stdin.
import { readFileSync } from 'node:fs';
import { runHook } from './hook.js';

let stdin = '';
try {
  stdin = readFileSync(0, 'utf8');
} catch {
  // runHook blocks the call when there is no input.
}
const result = runHook(process.argv[2] ?? '', stdin);
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exitCode = result.exitCode;
