import type { Operator } from '@agent-relay/core';
import { formatNeedsHuman, formatPlan, formatSummary } from './format.js';

export interface CliIo {
  /** The folder that relative paths start from. */
  cwd: string;
  /** Relay's own folder, holding agents/ and fixtures/. */
  relayRoot: string;
  out(line: string): void;
  ask(prompt: string): Promise<string>;
}

async function askText(io: CliIo, prompt: string): Promise<string> {
  for (;;) {
    const reply = (await io.ask(prompt)).trim();
    if (reply) return reply;
  }
}

/** Repeats until the reply is one of the keys: the full word or its short form. */
async function choose<T extends string>(
  io: CliIo,
  prompt: string,
  choices: Array<[value: T, shortcut: string]>,
): Promise<T> {
  for (;;) {
    const reply = (await io.ask(prompt)).trim().toLowerCase();
    const match = choices.find(([value, shortcut]) => reply === value || reply === shortcut);
    if (match) return match[0];
  }
}

export function createPromptOperator(io: CliIo): Operator {
  return {
    async askQuestion({ question, index, total }) {
      io.out(`\nQuestion ${index + 1} of ${total}: ${question}`);
      return askText(io, '> ');
    },

    async reviewPlan(view) {
      io.out(formatPlan(view));
      return choose(io, '[a]pprove, [r]eject, or re[l]oad after editing tasks.json: ', [
        ['approve', 'a'],
        ['reject', 'r'],
        ['reload', 'l'],
      ]);
    },

    async resolveNeedsHuman(view) {
      io.out(formatNeedsHuman(view));
      const retry: Array<['retry', string]> = view.canRetry ? [['retry', 'r']] : [];
      const action = await choose<'retry' | 'skip' | 'stop'>(
        io,
        `${view.canRetry ? '[r]etry with a note, ' : ''}[s]kip the task, or s[t]op the run: `,
        [...retry, ['skip', 's'], ['stop', 't']],
      );
      if (action !== 'retry') return { action };
      return { action, note: await askText(io, 'Note for the Builder: ') };
    },

    async reviewFinal(summary) {
      io.out(formatSummary(summary));
      return choose(io, '[a]pprove or [r]eject merging relay/integration: ', [
        ['approve', 'a'],
        ['reject', 'r'],
      ]);
    },
  };
}
