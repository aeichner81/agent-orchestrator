// AC-30: default agents in agents/*.md, overridable and extendable in the target's .relay/agents/.
import { afterAll, describe, expect, it } from 'vitest';
import { loadAgents } from '../src/index.js';
import { put, removeTempDirs, REPO_ROOT, tempDir } from './support/tmp.js';

afterAll(removeTempDirs);

const definition = (name: string, extra: Record<string, string> = {}, body = 'Be strict.') => {
  const fields = {
    name,
    role: 'reviewer',
    model: 'opus',
    allowedTools: '[Read]',
    maxTurns: '10',
    maxBudgetUsd: '1.5',
    ...extra,
  };
  const frontmatter = Object.entries(fields).map(([key, value]) => `${key}: ${value}`);
  return ['---', ...frontmatter, '---', '', body, ''].join('\r\n');
};

function loadWith(files: Record<string, string>) {
  const target = tempDir();
  for (const [file, content] of Object.entries(files)) put(target, `.relay/agents/${file}`, content);
  return loadAgents({ relayRoot: REPO_ROOT, targetDir: target });
}

describe('default agents', () => {
  it('loads all six with every frontmatter field and the agreed models (D3)', () => {
    const agents = loadWith({});
    const models = Object.fromEntries(Object.values(agents).map((a) => [a.name, a.model]));
    expect(models).toEqual({
      analyst: 'haiku',
      planner: 'opus',
      builder: 'sonnet',
      tester: 'haiku',
      reviewer: 'sonnet',
      integrator: 'sonnet',
    });
    for (const agent of Object.values(agents)) {
      expect(agent.role).toBe(agent.name);
      expect(agent.allowedTools.length).toBeGreaterThan(0);
      expect(agent.maxTurns).toBe(40);
      expect(agent.maxBudgetUsd).toBe(3);
      expect(agent.systemPrompt.length).toBeGreaterThan(40);
    }
  });

  it('gives the read-only agents no editing tools (spec section 6)', () => {
    const agents = loadWith({});
    for (const name of ['analyst', 'reviewer']) {
      expect(agents[name]?.allowedTools).not.toContain('Edit');
      expect(agents[name]?.allowedTools).not.toContain('Write');
    }
  });
});

describe('target overrides', () => {
  it("replaces the default Reviewer with the target's reviewer.md", () => {
    const agents = loadWith({ 'reviewer.md': definition('reviewer') });
    expect(agents.reviewer).toEqual({
      name: 'reviewer',
      role: 'reviewer',
      model: 'opus',
      allowedTools: ['Read'],
      maxTurns: 10,
      maxBudgetUsd: 1.5,
      systemPrompt: 'Be strict.',
    });
    expect(Object.keys(agents)).toHaveLength(6);
  });

  it('adds a new agent definition from a new file', () => {
    const agents = loadWith({ 'security.md': definition('security') });
    expect(agents.security?.systemPrompt).toBe('Be strict.');
    expect(Object.keys(agents)).toHaveLength(7);
  });

  it.each([
    ['no frontmatter', 'Just a prompt', /frontmatter/],
    ['broken YAML', '---\nname: [\n---\nbody', /frontmatter/],
    ['a missing field', '---\nname: reviewer\n---\nbody', /model/],
    ['a bad number', definition('reviewer', { maxTurns: '0' }), /maxTurns/],
    ['an unknown field', definition('reviewer', { color: 'red' }), /color/],
    ['an empty prompt', definition('reviewer', {}, ''), /systemPrompt/],
    ['a name that differs from the file name', definition('strict-reviewer'), /must match the file name/],
  ])('rejects %s, naming the file', (_label, content, message) => {
    expect(() => loadWith({ 'reviewer.md': content })).toThrow(message);
    expect(() => loadWith({ 'reviewer.md': content })).toThrow(/reviewer\.md/);
  });
});
