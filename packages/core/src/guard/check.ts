// AC-5, AC-22, AC-23: decides whether one tool call may run. Anything unknown is blocked.
// This is a safety net and not a sandbox: it can't see what a program does once it runs.
import type { AgentRole } from '../runners/types.js';
import { checkShellCommand, mentionsEnvFile } from './bash.js';
import { matchesAny } from './glob.js';
import { RepoPaths } from './paths.js';
import { parseShell } from './shell.js';

export interface GuardContext {
  role: AgentRole;
  /** The target repo. From Phase 4, the task's worktree. */
  root: string;
  /** Extra files no agent may change, such as the run's spec. */
  protectedPaths: string[];
  /** The files the Tester may change (D53), as globs relative to the repo. */
  testPaths: string[];
  /** The one command the Tester may run (D54). */
  testCommand: string;
  /** The only files the Integrator may change: those in conflict (D65). */
  editable?: string[];
  realpath?: (path: string) => string;
}

export type GuardDecision = { allow: true } | { allow: false; reason: string };

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'StructuredOutput']);
const KNOWN_TOOLS = new Set([...READ_TOOLS, 'Write', 'Edit', 'Bash']);
/** What a role may do beyond reading. The Analyst, Planner and Reviewer get nothing (AC-23). */
const CHANGING_TOOLS: Partial<Record<AgentRole, string[]>> = {
  builder: ['Write', 'Edit', 'Bash'],
  tester: ['Write', 'Edit', 'Bash'],
  integrator: ['Edit'],
};

const allow: GuardDecision = { allow: true };
const deny = (reason: string): GuardDecision => ({ allow: false, reason });

/** Null if the command is the test command, with plain arguments and nothing else. */
function testerCommandProblem(paths: RepoPaths, command: string, testCommand: string): string | null {
  const only = `the Tester may only run ${testCommand || 'the test command, and none is set'}`;
  if (!testCommand.trim()) return only;
  const general = checkShellCommand(paths, command);
  if (general) return general;
  try {
    const [pipeline, ...more] = parseShell(command);
    const allowed = parseShell(testCommand)[0]?.[0]?.words.map((word) => word.value) ?? [];
    const simple =
      pipeline?.length === 1 && more.length === 0 &&
      pipeline[0]?.redirects.length === 0 &&
      pipeline[0].words.every((word) => !word.dynamic && !word.glob && word.subs.length === 0);
    const start = pipeline?.[0]?.words.map((word) => word.value).slice(0, allowed.length) ?? [];
    const same = allowed.length > 0 && start.length === allowed.length && start.every((v, i) => v === allowed[i]);
    return simple && same ? null : only;
  } catch {
    return only;
  }
}

export function checkToolCall(tool: string, input: unknown, context: GuardContext): GuardDecision {
  if (!KNOWN_TOOLS.has(tool)) return deny(`the tool ${tool} is not allowed`);
  if (!READ_TOOLS.has(tool) && !CHANGING_TOOLS[context.role]?.includes(tool)) {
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
  if (tool === 'Bash') {
    const problem =
      context.role === 'tester'
        ? testerCommandProblem(paths, value, context.testCommand)
        : checkShellCommand(paths, value);
    return problem ? deny(problem) : allow;
  }

  const problem = paths.writeProblem(value);
  if (problem) return deny(problem);
  if (context.role === 'tester') {
    const relative = paths.repoRelative(value);
    if (relative === null || !matchesAny(context.testPaths, relative, paths.ignoreCase)) {
      return deny(`${value} is not a test file, and the Tester may change test files only`);
    }
  }
  if (context.role === 'integrator') {
    const relative = paths.repoRelative(value);
    const plain = (path: string) => (paths.ignoreCase ? path.toLowerCase() : path);
    if (relative === null || !(context.editable ?? []).some((file) => plain(file) === plain(relative))) {
      return deny(`${value} is not in conflict, and the Integrator may change conflicted files only`);
    }
  }
  return allow;
}
