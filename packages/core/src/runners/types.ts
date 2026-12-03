import { z } from 'zod';
import type { AgentDefinition } from '../config/agents.js';
import type { RelayConfig } from '../config/config.js';
import type { Task } from '../graph/schema.js';

export const AgentRoleSchema = z.enum([
  'analyst', 'planner', 'builder', 'tester', 'reviewer', 'integrator',
]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

/** What each kind of agent hands back to the engine. */
export const AgentResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('questions'), questions: z.array(z.string().min(1)) }),
  // The graph is checked later by validateTaskGraph, so that bad plans can be retried.
  // It is optional because a model can return no structured output at all (RESEARCH section 8).
  z.strictObject({ kind: z.literal('plan'), graph: z.unknown().optional(), planMarkdown: z.string() }),
  z.strictObject({ kind: z.literal('build'), summary: z.string() }),
  z.strictObject({ kind: z.literal('test'), passed: z.boolean(), report: z.string().min(1) }),
  z
    .strictObject({ kind: z.literal('review'), approved: z.boolean(), points: z.array(z.string().min(1)) })
    .refine((r) => r.approved || r.points.length > 0, {
      message: 'Request changes needs at least one numbered point',
      path: ['points'],
    }),
  z.strictObject({ kind: z.literal('integrate'), merged: z.boolean(), output: z.string() }),
]);
export type AgentResult = z.infer<typeof AgentResultSchema>;

export const RESULT_KIND: Record<AgentRole, AgentResult['kind']> = {
  analyst: 'questions',
  planner: 'plan',
  builder: 'build',
  tester: 'test',
  reviewer: 'review',
  integrator: 'integrate',
};

/** The facts an agent is given. `prompt` is the same information as text. */
export interface AgentInput {
  specPath: string;
  /** The target's CLAUDE.md, if it has one (AC-32). */
  projectRules?: string;
  task: Task | null;
  answers: Array<{ question: string; answer: string }>;
  /** Why the last attempt was sent back, plus any note from the operator. */
  feedback: string[];
  planErrors: string[];
  /** For the Reviewer: what the task changed (D55). The patch may be cut short. */
  diff?: { summary: string; stat: string; patch: string; truncated: boolean };
  /** For the Tester: the one command it may run, and the files it may change (D54). */
  testing?: { command: string; paths: string[] };
  /** For the Tester: its own failure and why the Builder changed nothing (D81). */
  retest?: string;
  /** Files that hold merge conflict markers, to be resolved (D64, D65). */
  conflicts?: string[];
}

export interface AgentCall {
  callId: string;
  role: AgentRole;
  /** The agent instance, for example "builder:T2". One dashboard lane each. */
  agentId: string;
  taskId: string | null;
  /** 1 for the first completed call of this role on this task, then 2, and so on. */
  attempt: number;
  definition: AgentDefinition;
  prompt: string;
  input: AgentInput;
  cwd: string;
  /** Where the runner may keep its own files. Agents can't write there. */
  runDir: string;
  /** Files no agent may change, on top of the guard's own list. */
  protectedPaths: string[];
  /** The only files the Integrator may change: those in conflict (D65). Empty for every other role. */
  editable: string[];
  commands: RelayConfig['commands'];
  /** The files a Tester may change (D53). */
  testPaths: RelayConfig['testPaths'];
  limits: RelayConfig['budget'];
  /** Takes each line of the call's full transcript, as the runner got it (AC-29). */
  transcript?: (line: string) => void;
}

/** A runner's output. The engine adds the timestamp, agent and task ID. */
export type RunnerEvent =
  | { type: 'tool_used'; tool: string; summary: string }
  | { type: 'message'; text: string }
  | { type: 'tool_blocked'; tool: string; summary: string; reason: string }
  | { type: 'cost_update'; costUsd: number; inputTokens: number; outputTokens: number }
  | { type: 'result'; result: AgentResult };

/** The subscription usage limit was hit, so the run must pause (NFR-6). */
export class UsageLimitError extends Error {}

/** A call stopped because it reached its dollar or turn cap (AC-24). Its cost is still reported. */
export class CallLimitError extends Error {
  constructor(message: string, readonly cap: 'call_usd' | 'call_turns') {
    super(message);
  }
}

export interface Runner {
  run(call: AgentCall, signal: AbortSignal): AsyncIterable<RunnerEvent>;
}
