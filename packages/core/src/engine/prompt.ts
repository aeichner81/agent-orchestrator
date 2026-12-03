import type { AgentInput, AgentRole } from '../runners/types.js';

/** The agent's input as text. Its system prompt comes from its definition. */
export function buildPrompt(input: AgentInput): string {
  const parts = [`Spec: ${input.specPath}`];
  if (input.projectRules) {
    parts.push(`Read CLAUDE.md at ${input.projectRules} before you start, and follow it.`);
  }
  const { task } = input;
  if (task) {
    parts.push(
      [
        `Task ${task.id}: ${task.title}`,
        task.description,
        `Acceptance criteria: ${task.acceptanceCriteria.join(', ') || '(none)'}`,
        `Likely files: ${task.likelyFiles.join(', ') || '(not known)'}`,
      ].join('\n'),
    );
  }
  if (input.answers.length > 0) {
    const answers = input.answers.map((a) => `Q: ${a.question}\nA: ${a.answer}`).join('\n');
    parts.push(`The operator's answers:\n${answers}`);
  }
  if (input.feedback.length > 0) parts.push(`This was sent back to you:\n${input.feedback.join('\n\n')}`);
  if (input.conflicts) {
    parts.push(
      `These files hold merge conflict markers: ${input.conflicts.join(', ')}\nResolve every one, changing only the conflicting sections.`,
    );
  }
  if (input.testing) {
    parts.push(
      `Run the tests with: ${input.testing.command}\nYou may change only files that match: ${input.testing.paths.join(', ')}\n` +
        'Quote the test output in your report.',
    );
  }
  if (input.retest) {
    parts.push(
      'The Builder was sent your failure report and changed nothing. Check again: was the failure real? ' +
        `Report what you find this time.\n\n${input.retest}`,
    );
  }
  if (input.diff) {
    const { summary, stat, patch, truncated } = input.diff;
    const cut = truncated ? '\n(The patch was cut short. Read the files for the rest.)' : '';
    parts.push(`What this task changed:\n${summary || '(no changes found)'}\n${stat}\n\n${patch}${cut}`);
  }
  if (input.planErrors.length > 0) {
    parts.push(`Your last plan was rejected. Fix every error:\n${input.planErrors.join('\n')}`);
  }
  return parts.join('\n\n');
}

export function summarisePrompt(role: AgentRole, input: AgentInput, attempt: number): string {
  const subject = input.task ? `${input.task.id} "${input.task.title}"` : 'the spec';
  const extra = input.feedback.length > 0 || input.planErrors.length > 0 ? ', with feedback' : '';
  return `${role}: ${subject} (attempt ${attempt}${extra})`;
}
