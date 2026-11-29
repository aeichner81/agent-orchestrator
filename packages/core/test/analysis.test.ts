// AC-11 (fake runner): the Analyst's questions.
import { afterAll, describe, expect, it } from 'vitest';
import { run, tick } from './support/harness.js';
import { task } from './support/graphs.js';
import { ofType, startedAgents } from './support/timeline.js';
import { removeTempDirs } from './support/tmp.js';

afterAll(removeTempDirs);

const tasks = [task('T1')];
const questions = (count: number) => Array.from({ length: count }, (_, i) => `Question ${i + 1}?`);

describe('AC-11: analysis', () => {
  it.each([
    ['the default of 5', undefined, 5],
    ['the configured number', { maxQuestions: 2 }, 2],
  ])('asks at most %s, and logs what it dropped (D21)', async (_name, config, limit) => {
    const asked: string[] = [];
    const { events } = await run({
      tasks,
      config,
      questions: questions(7),
      operator: {
        askQuestion: async ({ question, total }) => {
          asked.push(question);
          expect(total).toBe(limit);
          return 'yes';
        },
      },
    });
    expect(asked).toEqual(questions(limit));
    const notes = ofType(events, 'message').filter((e) => e.payload.kind === 'note');
    expect(notes.map((e) => e.payload.text).join()).toContain(`dropped ${7 - limit}`);
  });

  it('asks one at a time', async () => {
    let waiting = 0;
    let peak = 0;
    await run({
      tasks,
      questions: questions(3),
      operator: {
        askQuestion: async () => {
          peak = Math.max(peak, ++waiting);
          for (let i = 0; i < 3; i++) await tick();
          waiting--;
          return 'ok';
        },
      },
    });
    expect(peak).toBe(1);
  });

  it('saves the answers to .relay/answers.md before planning, and gives them to the Planner', async () => {
    const { file, runner, events } = await run({ tasks, questions: questions(2) });
    expect(await file('.relay/answers.md')).toBe(
      '# Answers\n\n## Question 1?\n\nanswer 1\n\n## Question 2?\n\nanswer 2\n',
    );
    const planner = runner.calls.find((c) => c.role === 'planner');
    expect(planner?.input.answers).toEqual([
      { question: 'Question 1?', answer: 'answer 1' },
      { question: 'Question 2?', answer: 'answer 2' },
    ]);
    expect(planner?.prompt).toContain('answer 2');
    const saved = events.findIndex((e) => e.type === 'message' && e.payload.kind === 'answers_saved');
    const planning = events.findIndex((e) => e.type === 'agent_started' && e.agent === 'planner');
    expect(saved).toBeGreaterThan(-1);
    expect(planning).toBeGreaterThan(saved);
  });

  it('with no questions, writes an empty answers.md and goes to planning (D14)', async () => {
    const { file, operator, events } = await run({ tasks, questions: [] });
    expect(await file('.relay/answers.md')).toBe('');
    expect(operator.log).not.toContain('askQuestion');
    expect(startedAgents(events).slice(0, 2)).toEqual(['analyst', 'planner']);
  });
});
