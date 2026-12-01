// NFR-4: the hook protocol. T0 showed that only exit 2, or onFailure "block", stops a call.
import { describe, expect, it } from 'vitest';
import { encodeGuardConfig, runHook } from '../src/guard/hook.js';

const config = encodeGuardConfig({
  role: 'builder',
  root: '/home/op/work space/target repo',
  protectedPaths: [],
  testPaths: [],
  testCommand: '',
});

const stdin = (tool_name: string, tool_input: unknown) =>
  JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 'toolu_1' });

describe('guard hook', () => {
  it('prints nothing and exits 0 to allow', () => {
    expect(runHook(config, stdin('Bash', { command: 'npm test' }))).toEqual({
      exitCode: 0, stdout: '', stderr: '',
    });
  });

  it('prints a deny decision with the reason', () => {
    const result = runHook(config, stdin('Bash', { command: 'git push' }));
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringMatching(/^Relay guard: .*git push/i),
      },
    });
  });

  it.each([
    ['input that is not JSON', config, 'not json'],
    ['input with no tool name', config, '{}'],
    ['no configuration', '', stdin('Read', { file_path: 'a' })],
    ['a broken configuration', 'bm90IGpzb24', stdin('Read', { file_path: 'a' })],
    ['a configuration with an unknown role', Buffer.from('{"role":"x","root":"/a","protectedPaths":[]}').toString('base64url'), stdin('Read', { file_path: 'a' })],
  ])('exits 2, which blocks, on %s', (_name, encoded, input) => {
    const result = runHook(encoded, input);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/Relay guard/);
  });
});
