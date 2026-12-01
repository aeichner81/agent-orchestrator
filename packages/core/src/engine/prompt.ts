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
