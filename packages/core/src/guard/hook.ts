// The PreToolUse hook protocol. Exit 2 blocks. Any other failure would let the call through
// without onFailure "block", so every error here ends in exit 2.
import { z } from 'zod';
import { AgentRoleSchema } from '../runners/types.js';
import { checkToolCall } from './check.js';

const GuardConfigSchema = z.strictObject({
  role: AgentRoleSchema,
  root: z.string().min(1),
  protectedPaths: z.array(z.string()),
  testPaths: z.array(z.string()),
  testCommand: z.string(),
  editable: z.array(z.string()).default([]),
});
export type GuardConfig = z.input<typeof GuardConfigSchema>;

const HookInputSchema = z.object({ tool_name: z.string().min(1), tool_input: z.unknown() });

/** The settings travel as an argument, so there is no file for an agent to change. */
export const encodeGuardConfig = (config: GuardConfig): string =>
  Buffer.from(JSON.stringify(config)).toString('base64url');

export function runHook(encodedConfig: string, stdin: string) {
  try {
    const config = GuardConfigSchema.parse(
      JSON.parse(Buffer.from(encodedConfig, 'base64url').toString('utf8')),
    );
    const input = HookInputSchema.parse(JSON.parse(stdin));
    const decision = checkToolCall(input.tool_name, input.tool_input, config);
    if (decision.allow) return { exitCode: 0, stdout: '', stderr: '' };
    const stdout = JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `Relay guard: ${decision.reason}`,
      },
    });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (error) {
    const stderr = `Relay guard could not check this call, so it is blocked: ${(error as Error).message}`;
    return { exitCode: 2, stdout: '', stderr };
  }
}
