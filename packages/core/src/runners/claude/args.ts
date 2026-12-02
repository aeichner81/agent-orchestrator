// The headless command line. Every flag here was checked with real calls (RESEARCH section 12).
import { encodeGuardConfig } from '../../guard/hook.js';
import { TaskGraphSchema } from '../../graph/schema.js';
import { z } from 'zod';
import type { AgentCall, AgentRole } from '../types.js';

const READING = ['Read', 'Grep', 'Glob'];

/** The most a role may be given, whatever its agent file asks for (AC-23). */
const ROLE_TOOLS: Partial<Record<AgentRole, string[]>> = {
  analyst: READING,
  planner: READING,
  builder: [...READING, 'Edit', 'Write', 'Bash'],
  // D54: it may write only test files and run only the test command, which the rules below and the guard enforce.
  tester: [...READING, 'Edit', 'Write', 'Bash'],
  // D55: read-only. Relay puts the diff in its prompt, so it needs no shell.
  reviewer: READING,
  // D65: called only for a conflict. Relay does the merging and runs the checks.
  integrator: [...READING, 'Edit'],
};

const DENIED = ['Bash(git push)', 'Bash(git push *)', 'Read(./.env*)', 'Read(./**/.env*)'];

function resultSchema(role: AgentRole): object {
  const text = { type: 'string' };
  const object = (properties: Record<string, unknown>) => ({
    type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
  });
  if (role === 'analyst') return object({ questions: { type: 'array', items: text } });
  if (role === 'builder') return object({ summary: text });
  if (role === 'tester') return object({ passed: { type: 'boolean' }, report: text });
  if (role === 'integrator') return object({ merged: { type: 'boolean' }, output: text });
  if (role === 'reviewer') return object({ approved: { type: 'boolean' }, points: { type: 'array', items: text } });
  if (role === 'planner') {
    const graph: Record<string, unknown> = { ...z.toJSONSchema(TaskGraphSchema) };
    delete graph.$schema;
    return object({ planMarkdown: text, graph });
  }
  throw new Error(`The Claude runner can't run the ${role}`);
}

export const toolsFor = (call: AgentCall): string[] =>
  (ROLE_TOOLS[call.role] ?? []).filter((tool) => call.definition.allowedTools.includes(tool));

/**
 * What runs without asking. In dontAsk mode, reads inside the folder need no rule, and a bare
 * rule such as "Read" would reach outside it, so there are none.
 */
function allowRules(call: AgentCall, tools: string[]): string[] {
  const rules: string[] = [];
  if (tools.includes('Edit') || tools.includes('Write')) {
    if (call.role === 'tester') {
      for (const glob of call.testPaths) rules.push(`Edit(./${glob.replace(/^\.\//, '')})`);
    } else if (call.role === 'integrator') {
      for (const file of call.editable) rules.push(`Edit(./${file})`);
    } else rules.push('Edit(./**)');
  }
  if (tools.includes('Bash')) {
    const { test, lint, build } = call.commands;
    for (const command of call.role === 'tester' ? [test] : [test, lint, build]) {
      if (command.trim()) rules.push(`Bash(${command})`, `Bash(${command} *)`);
    }
  }
  return rules;
}

/** onFailure "block" matters: without it, a hook that crashes lets the call through. */
export function guardSettings(call: AgentCall, hookScript: string): string {
  const config = encodeGuardConfig({
    role: call.role, root: call.cwd, protectedPaths: call.protectedPaths,
    testPaths: call.testPaths, testCommand: call.commands.test,
    ...(call.editable.length > 0 ? { editable: call.editable } : {}),
  });
  const hook = {
    type: 'command',
    command: process.execPath,
    args: [hookScript, config],
    timeout: 30,
    onFailure: 'block',
  };
  return JSON.stringify({
    disableAllHooks: false,
    hooks: { PreToolUse: [{ matcher: '*', hooks: [hook] }] },
  });
}

export function buildArgs(
  call: AgentCall,
  options: { hookScript: string; systemPromptFile: string },
): string[] {
  const tools = toolsFor(call);
  const allowed = allowRules(call, tools);
  const { definition, limits } = call;
  return [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--model', definition.model,
    '--tools', tools.join(','),
    ...(allowed.length > 0 ? ['--allowedTools', ...allowed] : []),
    '--disallowedTools', ...DENIED,
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    // D35: either place may tighten a limit.
    '--max-turns', String(Math.min(definition.maxTurns, limits.maxTurnsPerCall)),
    '--max-budget-usd', String(Math.min(definition.maxBudgetUsd, limits.maxUsdPerCall)),
    '--setting-sources', 'project',
    '--strict-mcp-config',
    '--settings', guardSettings(call, options.hookScript),
    '--system-prompt-file', options.systemPromptFile,
    '--json-schema', JSON.stringify(resultSchema(call.role)),
  ];
}
