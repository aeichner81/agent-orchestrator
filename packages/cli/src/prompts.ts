import type { Operator } from '@agent-relay/core';
import { formatBudget, formatNeedsHuman, formatPlan, formatSummary } from './format.js';
import type { RealAgents } from './real.js';

/** What `relay ui` serves (D70, D71). */
export interface UiOptions {
  repo: string;
  runId?: string;
  staticDir: string;
  port: number;
  open: boolean;
}

export interface CliIo {
  /** The folder that relative paths start from. */
  cwd: string;
  /** Relay's own folder, holding agents/ and fixtures/. */
  relayRoot: string;
  out(line: string): void;
  /** The signal aborts when the answer is no longer wanted. */
  ask(prompt: string, signal?: AbortSignal): Promise<string>;
  /** Aborted by Ctrl+C. */
  signal?: AbortSignal;
  /** The agents' starting environment. Defaults to this process's. */
  env?: Record<string, string | undefined>;
  /** Replaces the Claude runner and Git, for tests. */
  real?: (io: CliIo) => RealAgents;
  /** Replaces the dashboard server, for tests. */
  ui?: (options: UiOptions, io: CliIo) => Promise<void>;
}

async function askText(io: CliIo, prompt: string, signal?: AbortSignal): Promise<string> {
  for (;;) {
    const reply = (await io.ask(prompt, signal)).trim();
    if (reply) return reply;
  }
}

/** Repeats until the reply is one of the keys: the full word or its short form. */
async function choose<T extends string>(
  io: CliIo,
  prompt: string,
  choices: Array<[value: T, shortcut: string]>,
  signal?: AbortSignal,
): Promise<T> {
  for (;;) {
    const reply = (await io.ask(prompt, signal)).trim().toLowerCase();
    const match = choices.find(([value, shortcut]) => reply === value || reply === shortcut);
    if (match) return match[0];
  }
}

export function createPromptOperator(io: CliIo): Operator {
  return {
    async askQuestion({ question, index, total }, signal) {
      io.out(`\nQuestion ${index + 1} of ${total}: ${question}`);
      return askText(io, '> ', signal);
    },

    async reviewPlan(view, signal) {
      io.out(formatPlan(view));
      return choose(io, '[a]pprove, [r]eject, or re[l]oad after editing tasks.json: ', [
        ['approve', 'a'],
        ['reject', 'r'],
        ['reload', 'l'],
      ], signal);
    },

    async resolveNeedsHuman(view, signal) {
      io.out(formatNeedsHuman(view));
      const retry: Array<['retry', string]> = view.canRetry ? [['retry', 'r']] : [];
      const action = await choose<'retry' | 'skip' | 'stop'>(
        io,
        `${view.canRetry ? '[r]etry with a note, ' : ''}[s]kip the task, or s[t]op the run: `,
        [...retry, ['skip', 's'], ['stop', 't']],
        signal,
      );
      if (action !== 'retry') return { action };
      return { action, note: await askText(io, 'Note for the Builder: ', signal) };
    },

    async reviewFinal(summary, signal) {
      io.out(formatSummary(summary));
      return choose(io, '[a]pprove or [r]eject this result (Relay merges nothing either way): ', [
        ['approve', 'a'],
        ['reject', 'r'],
      ], signal);
    },

    async resolveBudget(view, signal) {
      io.out(formatBudget(view));
      const offered: Array<['continue' | 'raise' | 'stop', string]> = [
        ...(view.canContinue ? ([['continue', 'c']] as Array<['continue', string]>) : []),
        ['raise', 'r'],
        ['stop', 's'],
      ];
      const action = await choose(
        io,
        view.canContinue ? '[c]ontinue, [r]aise the cap or [s]top the run: ' : '[r]aise the cap or [s]top the run: ',
        offered,
        signal,
      );
      if (action !== 'raise') return { action };
      const turns = view.cap === 'call_turns';
      const floor = view.cap === 'run' ? Math.max(view.limit, view.spentUsd) : view.limit;
      for (;;) {
        const reply = await askText(io, turns ? 'New limit in turns: ' : 'New cap in dollars: ', signal);
        const value = Number(reply.replace(/^\$/, ''));
        if (Number.isFinite(value) && value > floor && (!turns || Number.isInteger(value))) {
          return turns ? { action, turns: value } : { action, usd: value };
        }
        io.out(`That must be a number above ${turns ? `${floor} (a whole number)` : `$${floor.toFixed(2)}`}.`);
      }
    },
  };
}
