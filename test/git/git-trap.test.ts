// AC-9, D36: this test group may run local Git, and nothing else.
import { execFile, execFileSync, execSync, spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { takeViolations } from '../support/trap.js';

const blocked = (run: () => unknown) => {
  expect(run).toThrow(/blocked in tests/);
  expect(takeViolations()).toHaveLength(1);
};

describe('the local-Git trap', () => {
  it('lets local Git run', () => {
    expect(execFileSync('git', ['--version']).toString()).toMatch(/git version/);
  });

  it.each([
    ['push'], ['fetch'], ['pull'], ['clone'], ['ls-remote'], ['remote'], ['submodule'], ['send-pack'],
  ])('blocks git %s', (subcommand) => {
    blocked(() => execFileSync('git', [subcommand]));
  });

  it('blocks a network subcommand hidden behind options', () => {
    blocked(() => execFileSync('git', ['-C', '.', 'push']));
    blocked(() => execFile('git', ['-c', 'core.hooksPath=/dev/null', 'fetch'], () => {}));
  });

  it('blocks -c settings that could run another program', () => {
    blocked(() => execFileSync('git', ['-c', 'alias.x=!sh', 'status']));
    blocked(() => execFileSync('git', ['-c', 'core.sshCommand=x', 'status']));
  });

  it('blocks every other program and every other way of starting one', () => {
    blocked(() => execFileSync('node', ['-v']));
    blocked(() => execSync('git status'));
    blocked(() => spawn('git', ['status']));
  });
});
