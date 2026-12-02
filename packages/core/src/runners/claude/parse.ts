// Turns `claude -p --output-format stream-json` lines into Relay's events. Unknown lines and
// fields are ignored, because the CLI changes often.
import { AgentResultSchema, CallLimitError, UsageLimitError, type AgentResult, type AgentRole, type RunnerEvent } from '../types.js';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const string = (value: unknown) => (typeof value === 'string' ? value : '');
const number = (value: unknown) => (typeof value === 'number' && value > 0 ? value : 0);
const shorten = (text: string, length = 200) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
};

function summarise(input: unknown): string {
  if (!isObject(input)) return '';
  const value = input.command ?? input.file_path ?? input.pattern ?? input.path;
  return shorten(typeof value === 'string' ? value : JSON.stringify(input));
}

function limitError(resetsAt: unknown): UsageLimitError {
  const when = typeof resetsAt === 'number'
    ? ` It resets at ${new Date(resetsAt * 1000).toLocaleString()}.`
    : '';
  return new UsageLimitError(`The usage limit of your Claude plan was reached.${when}`);
}

/** What the model's structured output means for each role. */
function toResult(role: AgentRole, output: unknown): AgentResult {
  const kinds: Partial<Record<AgentRole, string>> = {
    analyst: 'questions', planner: 'plan', builder: 'build', tester: 'test', reviewer: 'review', integrator: 'integrate',
  };
  if (role === 'planner') {
    // A missing or odd plan is a validation failure, so the Planner gets to retry (RESEARCH 8).
    const fields = isObject(output) ? output : {};
    return {
      kind: 'plan',
      planMarkdown: string(fields.planMarkdown),
      ...(fields.graph === undefined ? {} : { graph: fields.graph }),
    };
  }
  if (!isObject(output)) throw new Error(`The ${role} returned no structured output`);
  return AgentResultSchema.parse({ ...output, kind: kinds[role] });
}

export class StreamParser {
  /** Set when the call has failed. The process should be stopped if it hasn't ended. */
  failure: Error | null = null;
  private finished = false;
  private readonly tools = new Map<string, { tool: string; summary: string }>();
  private readonly blocked = new Set<string>();

  constructor(private readonly role: AgentRole) {}

  push(line: string): RunnerEvent[] {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return [];
    }
    if (!isObject(message) || this.failure || this.finished) return [];
    switch (message.type) {
      case 'system':
        return this.system(message);
      case 'assistant':
      case 'user':
        return this.conversation(message);
      case 'rate_limit_event': {
        const info = isObject(message.rate_limit_info) ? message.rate_limit_info : {};
        if (info.status === 'rejected') this.failure = limitError(info.resetsAt);
        return [];
      }
      case 'result':
        return this.result(message);
      default:
        return [];
    }
  }

  /** Called when the process has ended. Throws if the call didn't succeed. */
  end(exitCode: number | null, stderr: string): void {
    if (this.failure) throw this.failure;
    if (this.finished) return;
    const detail = stderr.trim() ? `: ${shorten(stderr, 500)}` : '';
    throw new Error(`claude ended without a result (exit code ${exitCode ?? 'none'})${detail}`);
  }

  private system(message: Json): RunnerEvent[] {
    if (message.subtype === 'init') {
      // These two make sure the call can't bill per token or skip permission checks.
      const source = string(message.apiKeySource);
      if (source && source !== 'none') {
        this.failure = new Error(`claude is using an API key (${source}), which bills per token. Relay stopped it.`);
      } else if (message.permissionMode !== 'dontAsk') {
        this.failure = new Error(`claude started in the wrong permission mode: ${string(message.permissionMode)}`);
      }
    } else if (message.subtype === 'api_retry' && message.error === 'rate_limit') {
      this.failure = limitError(undefined);
    } else if (message.subtype === 'permission_denied') {
      // The rest of the message is advice to the model.
      const reason = string(message.message).split(' IMPORTANT:')[0] ?? '';
      return this.block(string(message.tool_use_id), string(message.tool_name), reason);
    }
    return [];
  }

  private conversation(message: Json): RunnerEvent[] {
    const inner = isObject(message.message) ? message.message : {};
    const content = Array.isArray(inner.content) ? inner.content.filter(isObject) : [];
    const events: RunnerEvent[] = [];
    for (const block of content) {
      if (block.type === 'text' && message.type === 'assistant' && string(block.text).trim()) {
        events.push({ type: 'message', text: string(block.text) });
      } else if (block.type === 'tool_use' && block.name !== 'StructuredOutput') {
        const use = { tool: string(block.name), summary: summarise(block.input) };
        this.tools.set(string(block.id), use);
        events.push({ type: 'tool_used', ...use });
      } else if (block.type === 'tool_result' && block.is_error === true) {
        const text = string(block.content);
        const id = string(block.tool_use_id);
        const hook = /^PreToolUse:\w+ hook error: /.exec(text);
        if (hook) events.push(...this.block(id, '', text.slice(hook[0].length)));
        else if (/denied by your permission settings/.test(text)) events.push(...this.block(id, '', text));
        // A tool the role was never given (the Reviewer's Bash) leaves no permission message.
        else if (/No such tool available/.test(text)) events.push(...this.block(id, '', text));
      }
    }
    return events;
  }

  private block(id: string, tool: string, reason: string): RunnerEvent[] {
    if (this.blocked.has(id)) return [];
    this.blocked.add(id);
    const use = this.tools.get(id);
    return [{
      type: 'tool_blocked',
      tool: use?.tool || tool || 'a tool',
      summary: use?.summary ?? '',
      reason: shorten(reason.replace(/<\/?tool_use_error>/g, ''), 280),
    }];
  }

  private result(message: Json): RunnerEvent[] {
    const events: RunnerEvent[] = [];
    // The final list also holds any block that left no trace earlier in the stream.
    const denials = Array.isArray(message.permission_denials) ? message.permission_denials : [];
    for (const denial of denials.filter(isObject)) {
      const id = string(denial.tool_use_id);
      if (!this.tools.has(id)) {
        this.tools.set(id, { tool: string(denial.tool_name), summary: summarise(denial.tool_input) });
      }
      events.push(...this.block(id, string(denial.tool_name), 'Denied by permissions'));
    }

    const usage = isObject(message.usage) ? message.usage : {};
    // Failed calls cost money too, so the cost is reported before the failure (RESEARCH 7).
    events.push({
      type: 'cost_update',
      costUsd: number(message.total_cost_usd),
      inputTokens: Math.round(
        number(usage.input_tokens) +
          number(usage.cache_creation_input_tokens) +
          number(usage.cache_read_input_tokens),
      ),
      outputTokens: Math.round(number(usage.output_tokens)),
    });

    // An unknown model gives subtype "success" with is_error true, so only is_error counts.
    if (message.is_error !== false) {
      const errors = Array.isArray(message.errors) ? message.errors.filter((e) => typeof e === 'string') : [];
      const detail = errors.join('; ') || string(message.result) || string(message.subtype) || 'no detail';
      const text = `claude reported an error: ${shorten(detail, 500)}`;
      if (message.api_error_status === 429) this.failure = limitError(undefined);
      else if (message.subtype === 'error_max_turns') this.failure = new CallLimitError(text, 'call_turns');
      else if (message.subtype === 'error_max_budget_usd') this.failure = new CallLimitError(text, 'call_usd');
      else this.failure = new Error(text);
      return events;
    }

    this.finished = true;
    try {
      events.push({ type: 'result', result: toResult(this.role, message.structured_output) });
    } catch (error) {
      this.failure = new Error(`The reply had no usable structured output: ${shorten((error as Error).message, 300)}`);
    }
    return events;
  }
}
