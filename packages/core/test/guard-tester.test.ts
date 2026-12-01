// AC-23 (Tester and Reviewer), AC-5, AC-22, NFR-4, D53, D54, D55: the guard's rules for the new roles.
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, RelayConfigSchema } from '../src/config/config.js';
import { checkToolCall, type GuardContext } from '../src/guard/check.js';
import { encodeGuardConfig, runHook } from '../src/guard/hook.js';
import type { AgentRole } from '../src/runners/types.js';

const TEST_PATHS = ['test/**', 'tests/**', '**/__tests__/**', '**/*.test.*', '**/*.spec.*'];

const PLATFORMS = [
  { name: 'Windows', root: 'D:\\Work Space\\target repo', sep: '\\', other: 'D:\\Work Space\\other' },
  { name: 'POSIX', root: '/home/op/work space/target repo', sep: '/', other: '/home/op/work space/other' },
];

const context = (root: string, role: AgentRole, extra: Partial<GuardContext> = {}): GuardContext => ({
  role,
  root,
  protectedPaths: [],
  testPaths: TEST_PATHS,
  testCommand: 'npm test',
  realpath: (path: string) => path,
  ...extra,
});

describe('the testPaths setting', () => {
  it('has defaults that cover the usual layouts', () => {
    expect(DEFAULT_CONFIG.testPaths).toEqual(TEST_PATHS);
  });

  it('is part of the strict config schema', () => {
    expect(RelayConfigSchema.safeParse({ ...DEFAULT_CONFIG, testPaths: ['spec/**'] }).success).toBe(true);
    expect(RelayConfigSchema.safeParse({ ...DEFAULT_CONFIG, testPaths: [] }).success).toBe(false);
    expect(RelayConfigSchema.safeParse({ ...DEFAULT_CONFIG, testPaths: [5] }).success).toBe(false);
  });
});

describe.each(PLATFORMS)('the Tester on $name paths', ({ root, sep, other }) => {
  const at = (...parts: string[]) => [root, ...parts].join(sep);
  const write = (tool: 'Write' | 'Edit', file: string, extra: Partial<GuardContext> = {}) =>
    checkToolCall(tool, { file_path: file }, context(root, 'tester', extra));

  it.each([
    ['test', 'tip.test.js'],
    ['test', 'deep', 'nested.js'],
    ['tests', 'a.js'],
    ['src', '__tests__', 'a.js'],
    ['src', 'tip.test.js'],
    ['src', 'tip.spec.ts'],
    ['tip.spec.js'],
  ])('may write the test file %s', (...parts) => {
    expect(write('Write', at(...parts)).allow).toBe(true);
    expect(write('Edit', at(...parts)).allow).toBe(true);
  });

  it('accepts relative paths too', () => {
    expect(write('Write', 'test/new.test.js').allow).toBe(true);
    expect(write('Write', 'src/tip.js').allow).toBe(false);
  });

  it.each([
    ['src', 'tip.js'],
    ['src', 'latest.js'],
    ['contest.ts'],
    ['testing', 'a.js'],
    ['src', 'test.txt'],
    ['package.json'],
    ['README.md'],
  ])('may not write the source file %s', (...parts) => {
    const decision = write('Write', at(...parts));
    expect(decision).toMatchObject({ allow: false, reason: expect.stringMatching(/test files/i) });
    expect(write('Edit', at(...parts)).allow).toBe(false);
  });

  it('still blocks protected and outside places that look like tests', () => {
    expect(write('Write', at('.git', 'hooks', 'pre-commit.test.js')).allow).toBe(false);
    expect(write('Write', at('.claude', 'a.test.js')).allow).toBe(false);
    expect(write('Write', at('.relay', 'runs', 'a.test.js')).allow).toBe(false);
    expect(write('Write', at('.env.test.js')).allow).toBe(false);
    expect(write('Write', [other, 'test', 'x.test.js'].join(sep)).allow).toBe(false);
    expect(write('Write', at('test', '..', 'src', 'tip.js')).allow).toBe(false);
    expect(write('Write', at('..', 'test', 'x.test.js')).allow).toBe(false);
  });

  it('follows a symlinked test folder to where it really points', () => {
    const realpath = (path: string) => (path === at('test', 'link') ? at('src') : path);
    expect(write('Write', at('test', 'link', 'tip.js'), { realpath }).allow).toBe(false);
  });

  it('follows the testPaths it is given', () => {
    const only = { testPaths: ['spec/**'] };
    expect(write('Write', at('spec', 'a.js'), only).allow).toBe(true);
    expect(write('Write', at('test', 'a.test.js'), only).allow).toBe(false);
  });

  it('blocks all writing when testPaths is empty', () => {
    expect(write('Write', at('test', 'a.test.js'), { testPaths: [] }).allow).toBe(false);
  });

  it('may read, and may not read .env files', () => {
    expect(checkToolCall('Read', { file_path: at('src', 'tip.js') }, context(root, 'tester')).allow).toBe(true);
    expect(checkToolCall('Read', { file_path: at('.env') }, context(root, 'tester')).allow).toBe(false);
  });
});

describe('the Tester and the shell', () => {
  const ROOT = '/home/op/work space/target repo';
  const run = (command: string, extra: Partial<GuardContext> = {}) =>
    checkToolCall('Bash', { command }, context(ROOT, 'tester', extra));

  it.each(['npm test', 'npm test -- --reporter=dot', 'npm   test'])('may run %s', (command) => {
    expect(run(command).allow).toBe(true);
  });

  it.each([
    'ls',
    'cat src/tip.js',
    'npm run lint',
    'npm run build',
    'npm testx',
    'npm install',
    'npm test && git push',
    'npm test; ls',
    'npm test | tee out.txt',
    'npm test > src/tip.js',
    'npm test $(ls)',
    'npm test `ls`',
    'npm test $HOME',
    'npm test *',
    'echo hi',
    'git status',
    'cat .env',
  ])('may not run %s', (command) => {
    expect(run(command).allow).toBe(false);
  });

  it('uses the configured test command', () => {
    expect(run('node --test', { testCommand: 'node --test' }).allow).toBe(true);
    expect(run('node --test test/a.test.js', { testCommand: 'node --test' }).allow).toBe(true);
    expect(run('npm test', { testCommand: 'node --test' }).allow).toBe(false);
  });

  it('blocks every command when no test command is set', () => {
    expect(run('npm test', { testCommand: '' }).allow).toBe(false);
  });

  it('gives a reason that names the test command', () => {
    expect(run('ls')).toMatchObject({ allow: false, reason: expect.stringContaining('npm test') });
  });
});

describe('the Reviewer', () => {
  const ROOT = '/home/op/work space/target repo';
  const as = (tool: string, input: unknown) => checkToolCall(tool, input, context(ROOT, 'reviewer'));

  it('may read, search and list', () => {
    expect(as('Read', { file_path: 'src/tip.js' }).allow).toBe(true);
    expect(as('Grep', { pattern: 'tip' }).allow).toBe(true);
    expect(as('Glob', { pattern: 'src/**' }).allow).toBe(true);
    expect(as('StructuredOutput', { approved: true, points: [] }).allow).toBe(true);
  });

  it.each([
    ['Write', { file_path: 'test/a.test.js' }],
    ['Edit', { file_path: 'test/a.test.js' }],
    ['Bash', { command: 'git diff HEAD~1' }],
    ['Bash', { command: 'npm test' }],
  ])('may not use %s', (tool, input) => {
    expect(as(tool, input)).toMatchObject({ allow: false, reason: expect.stringMatching(/reviewer/i) });
  });

  it('may not read .env files', () => {
    expect(as('Read', { file_path: '.env' }).allow).toBe(false);
  });
});

describe('the Builder is unchanged', () => {
  const ROOT = '/home/op/work space/target repo';
  it('still writes source files and runs commands, and the Tester rules do not apply', () => {
    const builder = context(ROOT, 'builder');
    expect(checkToolCall('Write', { file_path: 'src/tip.js' }, builder).allow).toBe(true);
    expect(checkToolCall('Bash', { command: 'ls' }, builder).allow).toBe(true);
    expect(checkToolCall('Bash', { command: 'git push' }, builder).allow).toBe(false);
  });
});

describe('the hook carries the Tester settings', () => {
  const ROOT = '/home/op/work space/target repo';
  const hook = (call: object, extra: Record<string, unknown> = {}) => {
    const config = encodeGuardConfig({
      role: 'tester', root: ROOT, protectedPaths: [], testPaths: TEST_PATHS, testCommand: 'npm test', ...extra,
    });
    return runHook(config, JSON.stringify(call));
  };

  it('allows a test file and blocks a source file', () => {
    expect(hook({ tool_name: 'Write', tool_input: { file_path: 'test/a.test.js' } }).stdout).toBe('');
    const blocked = hook({ tool_name: 'Write', tool_input: { file_path: 'src/tip.js' } });
    expect(blocked.exitCode).toBe(0);
    expect(JSON.parse(blocked.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('allows only the test command', () => {
    expect(hook({ tool_name: 'Bash', tool_input: { command: 'npm test' } }).stdout).toBe('');
    expect(hook({ tool_name: 'Bash', tool_input: { command: 'ls' } }).stdout).toContain('deny');
  });

  it('blocks when the settings are missing the Tester fields', () => {
    const config = Buffer.from(JSON.stringify({ role: 'tester', root: ROOT, protectedPaths: [] })).toString('base64url');
    const result = runHook(config, JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'test/a.test.js' } }));
    expect(result.exitCode).toBe(2);
  });
});
