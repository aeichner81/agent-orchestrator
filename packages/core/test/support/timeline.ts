// Assertions read the event log only, because the ACs say "verified from events".
import type { AgentRole, EventOf, EventType, RelayEvent } from '../../src/index.js';

export function ofType<T extends EventType>(events: RelayEvent[], type: T): Array<EventOf<T>> {
  return events.filter((e): e is EventOf<T> => e.type === type);
}

/** The most agents of these roles that were ever active at the same time. */
export function peakAgents(events: RelayEvent[], ...roles: AgentRole[]): number {
  const active = new Set<string>();
  let peak = 0;
  for (const event of events) {
    if (event.type === 'agent_started' && roles.includes(event.payload.role)) {
      active.add(event.payload.callId);
    }
    if (event.type === 'agent_finished') active.delete(event.payload.callId);
    peak = Math.max(peak, active.size);
  }
  return peak;
}

export function peakTasksInProgress(events: RelayEvent[]): number {
  const active = new Set<string>();
  let peak = 0;
  for (const event of ofType(events, 'task_status')) {
    if (['queued', 'done', 'needs_human'].includes(event.payload.status)) active.delete(event.taskId!);
    else active.add(event.taskId!);
    peak = Math.max(peak, active.size);
  }
  return peak;
}

export const doneIndex = (events: RelayEvent[], taskId: string) =>
  events.findIndex((e) => e.type === 'task_status' && e.taskId === taskId && e.payload.status === 'done');

export const firstAgentIndex = (events: RelayEvent[], taskId: string) =>
  events.findIndex((e) => e.type === 'agent_started' && e.taskId === taskId);

export const startedAgents = (events: RelayEvent[]) =>
  ofType(events, 'agent_started').map((e) => e.agent);

export const finalStatus = (events: RelayEvent[], taskId: string) =>
  ofType(events, 'task_status').filter((e) => e.taskId === taskId).at(-1)?.payload.status;
