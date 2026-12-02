// AC-35, NFR-7: the dashboard shares the engine's reducer, so that part of core must run in a browser.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as browser from '../src/browser.js';
import { REPO_ROOT } from './support/tmp.js';

/** Every file and package that is really loaded: type-only imports vanish when compiled. */
function graph(entry: string) {
  const files = new Set<string>();
  const packages = new Set<string>();
  const walk = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/^(?:import|export)\s+(?!type\s)[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
      const name = match[1]!;
      if (name.startsWith('.')) walk(resolve(dirname(file), name.replace(/\.js$/, '.ts')));
      else packages.add(name);
    }
  };
  walk(entry);
  return { files, packages: [...packages].sort() };
}

describe('@agent-relay/core/browser', () => {
  it('loads nothing from Node', () => {
    const { files, packages } = graph(join(REPO_ROOT, 'packages/core/src/browser.ts'));
    expect(files.size).toBeGreaterThan(5);
    expect(packages).toEqual(['zod']);
  });

  it('offers the event schema, the reducer and the log parser', () => {
    for (const name of ['RelayEventSchema', 'reduce', 'replay', 'parseEventLog', 'roundsOf', 'agentId', 'STAGE_ROLE']) {
      expect(browser, name).toHaveProperty(name);
    }
  });
});
