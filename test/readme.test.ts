// NFR-9: the README has every section the spec asks for, and its local links lead somewhere.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = new URL('../', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, root), 'utf8').replaceAll('\r\n', '\n');
const readme = () => read('README.md');

describe('README (NFR-9)', () => {
  it.each([
    'Watch a recorded run',
    'How it works',
    'The agents',
    'Guardrails',
    'Define your own agents',
    'Built a delivery forecaster with Relay',
    'Lessons',
    'How this was built with Claude Code',
  ])('has the section "%s"', (title) => {
    expect(readme().split('\n')).toContain(`## ${title}`);
  });

  it('opens with a one-paragraph pitch', () => {
    const [title, pitch] = readme().split('\n\n');
    expect(title).toBe('# Agent Relay');
    expect(pitch).not.toMatch(/^[#|\-`!]/);
  });

  it('links the replay and draws the pipeline', () => {
    expect(readme()).toContain('https://makers-guild.github.io/agent-orchestrator/');
    expect(readme()).toContain('```mermaid');
  });

  it('gives tasks, rounds, cost and time for the real run', () => {
    for (const figure of ['19 tasks', '11 rejections', '$6.38', '56 minutes']) {
      expect(readme()).toContain(figure);
    }
  });

  it('has no broken local links', () => {
    const links = [...readme().matchAll(/\]\((?!https?:|#)([^)\s#]+)/g)].map((match) => match[1]!);
    expect(links).toEqual(expect.arrayContaining(['docs/PLAN.md', 'docs/DECISIONS.md']));
    for (const link of links) expect(existsSync(fileURLToPath(new URL(link, root))), link).toBe(true);
  });

  it('is MIT licensed', () => {
    expect(read('LICENSE')).toMatch(/^MIT License\n/);
  });

  it('shows a screenshot of a rejection loop in the swimlanes', () => {
    const path = /!\[[^\]]*rejection[^\]]*\]\(([^)]+\.png)\)/i.exec(readme())?.[1];
    expect(path).toBeDefined();
    expect(readFileSync(new URL(path!, root)).subarray(1, 4).toString()).toBe('PNG');
  });
});
