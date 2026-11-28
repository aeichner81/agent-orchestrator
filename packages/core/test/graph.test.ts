// AC-2, AC-12: task graph validation. (The retry loop is covered in planning.test.ts.)
import { describe, expect, it } from 'vitest';
import { extractAcceptanceCriteria, validateTaskGraph } from '../src/index.js';
import { graphOf, task } from './support/graphs.js';

const ACS = ['AC-1', 'AC-2'];

function errorsFor(input: unknown, acs = ACS): string {
  const result = validateTaskGraph(input, acs);
  if (result.ok) throw new Error('expected the graph to be rejected');
  return result.errors.join('\n');
}

describe('extractAcceptanceCriteria (D18)', () => {
  it('reads list items that start with an AC ID, in order, without duplicates', () => {
    const spec = [
      '## Acceptance criteria',
      '- AC-1: first',
      '* **AC-2** second',
      '1. AC-10 (US-1): third',
      '  - AC-3 indented',
      '- AC-1 repeated',
    ].join('\n');
    expect(extractAcceptanceCriteria(spec)).toEqual(['AC-1', 'AC-2', 'AC-10', 'AC-3']);
  });

  it('ignores passing mentions and fenced code blocks', () => {
    const spec = [
      'See AC-7 for details.',
      '- This depends on AC-8.',
      '```',
      '- AC-9: inside code',
      '```',
      '- AC-1: real',
    ].join('\r\n');
    expect(extractAcceptanceCriteria(spec)).toEqual(['AC-1']);
  });

  it('fails with a clear error when the spec defines no AC IDs', () => {
    expect(() => extractAcceptanceCriteria('- Given a thing, it works')).toThrow(
      /no acceptance criteria.*AC-1/is,
    );
  });
});

describe('validateTaskGraph', () => {
  it('accepts a valid graph', () => {
    const graph = graphOf(
      task('T1', { acceptanceCriteria: ['AC-1'] }),
      task('T2', { acceptanceCriteria: ['AC-2'], dependsOn: ['T1'] }),
    );
    expect(validateTaskGraph(graph, ACS)).toEqual({ ok: true, graph });
  });

  it.each([
    ['not an object', 'nope'],
    ['no tasks', { tasks: [] }],
    ['a missing field', { tasks: [{ id: 'T1' }] }],
    ['an unknown size', { tasks: [{ ...task('T1'), size: 'XL' }] }],
    ['an extra field', { tasks: [{ ...task('T1'), owner: 'me' }] }],
    ['an ID unsafe for a branch name', { tasks: [task('T 1/..')] }],
  ])('rejects output that does not match the schema: %s (AC-12)', (_name, input) => {
    expect(errorsFor(input)).toMatch(/schema/i);
  });

  it('names the failing field in schema errors', () => {
    expect(errorsFor({ tasks: [{ ...task('T1'), size: 'XL' }] })).toContain('tasks.0.size');
  });

  it('rejects duplicate task IDs (AC-12)', () => {
    expect(errorsFor(graphOf(task('T1'), task('T1')))).toMatch(/duplicate task ID.*T1/i);
  });

  it('rejects a task that depends on itself (AC-2)', () => {
    expect(errorsFor(graphOf(task('T1', { dependsOn: ['T1'] })))).toContain('T1 -> T1');
  });

  it('rejects a longer dependency cycle and shows its path (AC-2)', () => {
    const graph = graphOf(
      task('T1', { dependsOn: ['T3'] }),
      task('T2', { dependsOn: ['T1'] }),
      task('T3', { dependsOn: ['T2'] }),
    );
    expect(errorsFor(graph)).toMatch(/dependency cycle: T1 -> T3 -> T2 -> T1/i);
  });

  it('lists every uncovered acceptance criterion (AC-2)', () => {
    const graph = graphOf(task('T1', { acceptanceCriteria: ['AC-1'] }));
    const errors = errorsFor(graph, ['AC-1', 'AC-2', 'AC-3']);
    expect(errors).toMatch(/not covered by any task: AC-2, AC-3/i);
  });

  it('rejects a task sized L (AC-12)', () => {
    expect(errorsFor(graphOf(task('T1', { size: 'L' })))).toMatch(/T1.*sized L.*split/i);
  });

  it('rejects a dependency on an unknown task (D22)', () => {
    expect(errorsFor(graphOf(task('T1', { dependsOn: ['T9'] })))).toMatch(/T1.*unknown task.*T9/i);
  });

  it('reports all rule errors together', () => {
    const graph = graphOf(
      task('T1', { size: 'L', acceptanceCriteria: [] }),
      task('T1', { dependsOn: ['T9'], acceptanceCriteria: [] }),
    );
    const errors = errorsFor(graph);
    expect(errors).toMatch(/duplicate/i);
    expect(errors).toMatch(/sized L/);
    expect(errors).toMatch(/unknown task/i);
    expect(errors).toMatch(/not covered/i);
  });
});
