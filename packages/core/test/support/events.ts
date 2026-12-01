import { DEFAULT_CONFIG, type EventOf, type EventType, type Payload, type RelayEvent } from '../../src/index.js';

export function ev<T extends EventType>(
  type: T,
  payload: Payload<T>,
  agent = 'engine',
  taskId: string | null = null,
  ts = '2026-01-01T00:00:00.000Z',
): EventOf<T> {
  return { ts, agent, taskId, type, payload } as EventOf<T>;
}

export const started = (): RelayEvent =>
  ev('run_started', {
    runId: 'r1',
    specPath: 'SPEC.md',
    targetDir: '/target',
    demo: true,
    scope: 'all',
    cliVersion: null,
    agentSpecPath: '/target/.relay/runs/r1/spec.md',
    claudeMd: false,
    criteria: ['AC-1'],
    config: DEFAULT_CONFIG,
  });

const graph = {
  tasks: [
    {
      id: 'T1',
      title: 'One',
      description: 'd',
      acceptanceCriteria: ['AC-1'],
      dependsOn: [],
      likelyFiles: [],
      size: 'S' as const,
    },
  ],
};

/** One valid event of every type, in an order the reducer accepts. */
export function oneOfEach(): RelayEvent[] {
  const call = { callId: 'builder:T1:1', role: 'builder' as const };
  return [
    started(),
    ev('plan_accepted', { graph, planMarkdown: '# Plan', source: 'planner' }),
    ev('gate', { gate: 'plan', decision: 'approve', note: null, needsHuman: [], blocked: [] }, 'operator'),
    ev('task_status', { status: 'building' }, 'engine', 'T1'),
    ev('agent_started', { ...call, attempt: 1, model: 'sonnet', promptSummary: 'Build' }, 'builder:T1', 'T1'),
    ev('tool_used', { callId: call.callId, tool: 'Write', summary: 'a.ts' }, 'builder:T1', 'T1'),
    ev('message', { callId: call.callId, kind: 'text', text: 'hi', question: null }, 'builder:T1', 'T1'),
    ev('cost_update', { ...call, costUsd: 0.5, inputTokens: 10, outputTokens: 5 }, 'builder:T1', 'T1'),
    ev('agent_finished', { ...call, result: { kind: 'build', summary: 'done' } }, 'builder:T1', 'T1'),
    ev('handoff', { from: 'builder:T1', to: 'tester:T1', reason: 'built', rejection: false, details: [] }, 'engine', 'T1'),
    ev('verdict', { callId: 'tester:T1:1', role: 'tester', verdict: 'pass', details: [], round: 1 }, 'tester:T1', 'T1'),
    ev('merge', { callId: 'integrator:T1:1', branch: 'relay/task-T1', into: 'relay/integration' }, 'integrator:T1', 'T1'),
    ev('error', { kind: 'agent_failed', message: 'boom', errors: [], source: null }),
    ev('run_paused', { kind: 'budget', reason: 'over the cap', spentUsd: 26, capUsd: 25 }),
    ev('run_resumed', {}),
    ev('run_finished', { outcome: 'completed', message: null }),
  ];
}
