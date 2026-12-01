// AC-31: relay.config.json in the target overrides Relay's defaults.
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, loadConfig } from '../src/index.js';
import { put, removeTempDirs, REPO_ROOT, tempDir } from './support/tmp.js';

afterAll(removeTempDirs);

function load(targetConfig?: unknown) {
  const target = tempDir();
  if (targetConfig !== undefined) {
    const text = typeof targetConfig === 'string' ? targetConfig : JSON.stringify(targetConfig);
    put(target, 'relay.config.json', text);
  }
  return loadConfig({ relayRoot: REPO_ROOT, targetDir: target });
}

describe('loadConfig', () => {
  it('has the agreed defaults (D5, D16, AC-34 setting)', () => {
    expect(DEFAULT_CONFIG).toEqual({
      runner: 'claude-code',
      stageOrder: ['build', 'test', 'review', 'integrate'],
      gates: { plan: true, final: true },
      maxParallel: 2,
      maxReviewRounds: 2,
      maxQuestions: 5,
      budget: { maxUsdPerCall: 3, maxUsdPerRun: 25, maxTurnsPerCall: 40 },
      commands: { test: 'npm test', lint: 'npm run lint', build: 'npm run build' },
      testPaths: ['test/**', 'tests/**', '**/__tests__/**', '**/*.test.*', '**/*.spec.*'],
    });
  });

  it("ships a relay.config.json that matches the built-in defaults", () => {
    expect(load()).toEqual(DEFAULT_CONFIG);
  });

  it('lets the target override each setting, merging nested objects', () => {
    const config = load({
      stageOrder: ['build', 'review', 'test', 'integrate'],
      gates: { final: false },
      maxParallel: 4,
      maxReviewRounds: 0,
      budget: { maxUsdPerRun: 5 },
      commands: { test: 'pnpm test' },
    });
    expect(config).toEqual({
      ...DEFAULT_CONFIG,
      stageOrder: ['build', 'review', 'test', 'integrate'],
      gates: { plan: true, final: false },
      maxParallel: 4,
      maxReviewRounds: 0,
      budget: { ...DEFAULT_CONFIG.budget, maxUsdPerRun: 5 },
      commands: { ...DEFAULT_CONFIG.commands, test: 'pnpm test' },
    });
  });

  it.each([
    [['build', 'integrate']],
    [['build', 'test', 'integrate']],
    [['build', 'review', 'integrate']],
  ])('allows leaving out test or review: %j (D16)', (stageOrder) => {
    expect(load({ stageOrder }).stageOrder).toEqual(stageOrder);
  });

  it.each([
    [['test', 'build', 'integrate'], /build must be first/],
    [['build', 'integrate', 'review'], /integrate must be last/],
    [['build', 'test'], /integrate must be last/],
    [['build', 'test', 'test', 'integrate'], /more than once/],
    [['build', 'deploy', 'integrate'], /stageOrder/],
  ])('rejects stage order %j (D16)', (stageOrder, message) => {
    expect(() => load({ stageOrder })).toThrow(message);
  });

  it.each([
    [{ maxParallel: 0 }, /maxParallel/],
    [{ maxReviewRounds: -1 }, /maxReviewRounds/],
    [{ budget: { maxUsdPerRun: -1 } }, /budget\.maxUsdPerRun/],
    [{ maxParalel: 3 }, /maxParalel/],
    [{ gates: { plan: 'yes' } }, /gates\.plan/],
    ['{ not json', /not valid JSON/],
    ['[1, 2]', /JSON object/],
  ])('rejects bad config %j with a clear error naming the file', (bad, message) => {
    expect(() => load(bad)).toThrow(message);
    expect(() => load(bad)).toThrow(/relay\.config\.json/);
  });
});
