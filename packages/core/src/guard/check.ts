// AC-5, AC-22, AC-23: decides whether one tool call may run. Anything unknown is blocked.
// This is a safety net and not a sandbox: it can't see what a program does once it runs.
import type { AgentRole } from '../runners/types.js';
import { checkShellCommand, mentionsEnvFile } from './bash.js';
import { RepoPaths } from './paths.js';

export interface GuardContext {
  role: AgentRole;
  /** The target repo. From Phase 4, the task's worktree. */
  root: string;
  /** Extra files no agent may change, such as the run's spec. */
  protectedPaths: string[];
  realpath?: (path: string) => string;
}

export type GuardDecision = { allow: true } | { allow: false; reason: string };

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'StructuredOutput']);
const BUILDER_TOOLS = new Set([...READ_TOOLS, 'Write', 'Edit', 'Bash']);

const allow: GuardDecision = { allow: true };
const deny = (reason: string): GuardDecision => ({ allow: false, reason });

export function checkToolCall(tool: string, input: unknown, context: GuardContext): GuardDecision {
  if (!BUILDER_TOOLS.has(tool)) return deny(`the tool ${tool} is not allowed`);
  // Until Phase 3 gives the Tester its own rules, only the Builder may change or run anything.
  if (context.role !== 'builder' && !READ_TOOLS.has(tool)) {
    return deny(`the ${context.role} may not use ${tool}`);
  }
  if (tool === 'StructuredOutput') return allow;
  if (typeof input !== 'object' || input === null) return deny(`${tool} has no readable input`);

  const fields = input as Record<string, unknown>;
  const required = tool === 'Bash' ? 'command' : tool === 'Grep' || tool === 'Glob' ? 'pattern' : 'file_path';
  const value = fields[required];
  if (typeof value !== 'string') return deny(`${tool} has no ${required}`);

  if (tool === 'Grep' || tool === 'Glob') {
    // A Grep pattern is search text, but a Glob pattern names files.
    const names = [fields.path, fields.glob, tool === 'Glob' ? value : undefined];
    const found = names.some((name) => typeof name === 'string' && mentionsEnvFile(name));
    return found ? deny('.env files are blocked') : allow;
  }
  if (tool === 'Read') return mentionsEnvFile(value) ? deny('.env files are blocked') : allow;

  const paths = new RepoPaths(context.root, context.protectedPaths, context.realpath);
  const problem = tool === 'Bash' ? checkShellCommand(paths, value) : paths.writeProblem(value);
  return problem ? deny(problem) : allow;
}
