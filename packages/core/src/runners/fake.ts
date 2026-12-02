import { z } from 'zod';
import {
  AgentResultSchema, AgentRoleSchema, RESULT_KIND,
  type AgentCall, type AgentRole, type Runner, type RunnerEvent,
} from './types.js';

const ScriptedEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('tool_used'), tool: z.string(), summary: z.string() }),
  z.strictObject({ type: z.literal('message'), text: z.string() }),
  z.strictObject({
    type: z.literal('tool_blocked'), tool: z.string(), summary: z.string(), reason: z.string(),
  }),
  z.strictObject({
    type: z.literal('cost_update'),
    costUsd: z.number().min(0),
    inputTokens: z.int().min(0),
    outputTokens: z.int().min(0),
  }),
]);

const ScriptedCallSchema = z.strictObject({
  role: AgentRoleSchema,
  taskId: z.string().nullable().default(null),
  attempt: z.int().min(1).default(1),
  events: z.array(ScriptedEventSchema).default([]),
  result: AgentResultSchema,
});

export const FakeScriptSchema = z.strictObject({
  /** Used by demo mode to answer the Analyst's questions. The runner ignores it. */
  answers: z.array(z.string()).default([]),
  calls: z.array(ScriptedCallSchema),
});

export type FakeScript = z.infer<typeof FakeScriptSchema>;
export type ScriptedCall = FakeScript['calls'][number];

export interface FakeRunnerOptions {
  /** Awaited before each result, so tests control which agents are still working. */
  hold?: (call: AgentCall) => Promise<void>;
}

const keyOf = (role: AgentRole, taskId: string | null, attempt: number) =>
  `${role} ${taskId ?? '(no task)'} attempt ${attempt}`;

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Agent call aborted'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Replays scripted responses. It holds no progress of its own, so a resumed run repeats exactly. */
export class FakeRunner implements Runner {
  /** Every call received, in order, for tests to inspect. */
  readonly calls: AgentCall[] = [];
  private readonly entries = new Map<string, ScriptedCall>();

  constructor(
    script: unknown,
    private readonly options: FakeRunnerOptions = {},
  ) {
    const parsed = FakeScriptSchema.safeParse(script);
    if (!parsed.success) {
      throw new Error(`Invalid FakeRunner script:\n${z.prettifyError(parsed.error)}`);
    }
    for (const entry of parsed.data.calls) {
      const key = keyOf(entry.role, entry.taskId, entry.attempt);
      if (entry.result.kind !== RESULT_KIND[entry.role]) {
        throw new Error(`Invalid FakeRunner script: ${key}: a ${entry.role} must return a ${RESULT_KIND[entry.role]} result`);
      }
      if (this.entries.has(key)) {
        throw new Error(`Invalid FakeRunner script: ${key} is scripted more than once`);
      }
      this.entries.set(key, entry);
    }
  }

  async *run(call: AgentCall, signal: AbortSignal): AsyncIterable<RunnerEvent> {
    this.calls.push(call);
    const key = keyOf(call.role, call.taskId, call.attempt);
    const entry = this.entries.get(key);
    if (!entry) throw new Error(`No scripted response for ${key}`);
    for (const event of entry.events) {
      signal.throwIfAborted();
      call.transcript?.(JSON.stringify(event));
      yield structuredClone(event);
    }
    if (this.options.hold) await untilAborted(this.options.hold(call), signal);
    signal.throwIfAborted();
    call.transcript?.(JSON.stringify({ type: 'result', result: entry.result }));
    yield { type: 'result', result: structuredClone(entry.result) };
  }
}
