import { z } from 'zod';
import { RelayConfigSchema } from '../config/schema.js';
import { TaskGraphSchema } from '../graph/schema.js';
import { AgentResultSchema, AgentRoleSchema } from '../runners/types.js';

export const TaskStatusSchema = z.enum([
  'queued', 'building', 'testing', 'in_review', 'integrating', 'done', 'needs_human',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const RunOutcomeSchema = z.enum([
  'completed', 'rejected', 'plan_invalid', 'stopped', 'failed', 'built_one_task',
]);
export type RunOutcome = z.infer<typeof RunOutcomeSchema>;

function event<T extends string, P extends z.ZodRawShape>(type: T, payload: P) {
  return z.strictObject({
    ts: z.iso.datetime(),
    agent: z.string().min(1),
    taskId: z.string().nullable(),
    type: z.literal(type),
    payload: z.strictObject(payload),
  });
}

const strings = z.array(z.string());

/** The NFR-3 event types, plus the five added by D17. */
export const RelayEventSchema = z.discriminatedUnion('type', [
  event('run_started', {
    runId: z.string(),
    specPath: z.string(),
    targetDir: z.string(),
    demo: z.boolean(),
    /** first_task is a Phase 2 real run, which stops after one build (D33). */
    scope: z.enum(['all', 'first_task']),
    cliVersion: z.string().nullable(),
    /** The copy of the spec that agents read (D40). */
    agentSpecPath: z.string(),
    /** Whether the target had a CLAUDE.md, which every agent is told to read (AC-32). */
    claudeMd: z.boolean(),
    /** "relay": a real run, where Relay merges (D58). "run": the scripted Integrator. "skip": logs from Phase 3. */
    integrate: z.enum(['run', 'skip', 'relay']).optional(),
    criteria: strings,
    config: RelayConfigSchema,
  }),
  event('agent_started', {
    callId: z.string(),
    role: AgentRoleSchema,
    attempt: z.int(),
    model: z.string(),
    promptSummary: z.string(),
  }),
  event('tool_used', { callId: z.string(), tool: z.string(), summary: z.string() }),
  event('message', {
    callId: z.string().nullable(),
    kind: z.enum(['text', 'note', 'answer', 'answers_saved']),
    text: z.string(),
    question: z.string().nullable(),
  }),
  event('handoff', {
    from: z.string(),
    to: z.string(),
    reason: z.string(),
    rejection: z.boolean(),
    details: strings,
  }),
  event('verdict', {
    callId: z.string(),
    role: z.enum(['tester', 'reviewer']),
    verdict: z.enum(['pass', 'fail', 'approve', 'request_changes']),
    details: strings,
    round: z.int(),
  }),
  event('gate', {
    gate: z.enum(['plan', 'final', 'needs_human']),
    decision: z.enum(['approve', 'reject', 'reload', 'off', 'retry', 'skip', 'stop']),
    note: z.string().nullable(),
    needsHuman: strings,
    blocked: strings,
  }),
  event('merge', { callId: z.string(), branch: z.string(), into: z.string() }),
  event('cost_update', {
    callId: z.string(),
    role: AgentRoleSchema,
    costUsd: z.number().min(0),
    inputTokens: z.int().min(0),
    outputTokens: z.int().min(0),
  }),
  event('error', {
    kind: z.enum(['plan_invalid', 'agent_failed', 'tool_blocked']),
    message: z.string(),
    errors: strings,
    source: z.enum(['planner', 'reload']).nullable(),
  }),
  event('run_finished', { outcome: RunOutcomeSchema, message: z.string().nullable() }),
  event('agent_finished', {
    callId: z.string(),
    role: AgentRoleSchema,
    result: AgentResultSchema,
    /** D74: a Builder sent back for rework left nothing to commit. */
    unchanged: z.literal(true).optional(),
    /** D81: nothing changed after a Tester failure, so the Tester checks once more. */
    retest: z.literal(true).optional(),
  }),
  event('task_status', { status: TaskStatusSchema }),
  event('plan_accepted', {
    graph: TaskGraphSchema,
    planMarkdown: z.string(),
    source: z.enum(['planner', 'reload']),
  }),
  event('run_paused', {
    kind: z.enum(['budget', 'agent_failed', 'rate_limit']),
    /** Which cap a budget pause is about (AC-24). Missing in older logs, where it means the run cap. */
    cap: z.enum(['run', 'call_usd', 'call_turns']).optional(),
    reason: z.string(),
    spentUsd: z.number(),
    /** The run cap, when that is why it paused. */
    capUsd: z.number().nullable(),
  }),
  event('run_resumed', {
    /** A cap the operator raised when resuming from a budget pause (D56). */
    raise: z
      .strictObject({
        runUsd: z.number().positive().optional(),
        callUsd: z.number().positive().optional(),
        callTurns: z.int().positive().optional(),
      })
      .optional(),
  }),
]);

export type RelayEvent = z.infer<typeof RelayEventSchema>;
export type EventType = RelayEvent['type'];
export type EventOf<T extends EventType> = Extract<RelayEvent, { type: T }>;
export type Payload<T extends EventType> = EventOf<T>['payload'];
