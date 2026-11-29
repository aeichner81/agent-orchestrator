// Demo mode: scripted agents, and an operator that answers by itself. No API calls.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeRunner, FakeScriptSchema, type Operator } from '@agent-relay/core';
import { formatNeedsHuman, formatPlan, formatSummary } from './format.js';
import type { CliIo } from './prompts.js';

export const demoSpecPath = (relayRoot: string) => join(relayRoot, 'fixtures', 'sample-spec', 'SPEC.md');

export function loadDemo(io: CliIo): { runner: FakeRunner; operator: Operator } {
  const path = join(io.relayRoot, 'fixtures', 'fake-runs', 'demo.json');
  const script = FakeScriptSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  const auto = (decision: string) => io.out(`(demo: ${decision} automatically)`);

  const operator: Operator = {
    async askQuestion({ question, index, total }) {
      const answer = script.answers[index] ?? 'No preference.';
      io.out(`\nQuestion ${index + 1} of ${total}: ${question}\n> ${answer}`);
      auto('answered');
      return answer;
    },
    async reviewPlan(view) {
      io.out(formatPlan(view));
      auto('approved');
      return 'approve';
    },
    async resolveNeedsHuman(view) {
      io.out(formatNeedsHuman(view));
      auto('skipped');
      return { action: 'skip' };
    },
    async reviewFinal(summary) {
      io.out(formatSummary(summary));
      auto('approved');
      return 'approve';
    },
  };
  return { runner: new FakeRunner(script), operator };
}
