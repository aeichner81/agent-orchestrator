import type { RelayEvent } from '@agent-relay/core';

/** The line to show for an event, or null for the ones the operator doesn't need. */
export function progressLine(event: RelayEvent): string | null {
  switch (event.type) {
    case 'agent_started':
      return `\n> ${event.payload.promptSummary} [${event.payload.model}]`;
    case 'tool_used':
      return `    ${event.payload.tool} ${event.payload.summary}`;
    case 'cost_update':
      return `    estimated cost of this call: $${event.payload.costUsd.toFixed(4)}`;
    case 'message':
      return event.payload.kind === 'note' ? `  ${event.payload.text}` : null;
    case 'error':
      // A rejected plan is shown with its errors elsewhere.
      return event.payload.kind === 'plan_invalid' ? null : `  ${event.payload.message}`;
    case 'merge':
      return `  Merged ${event.payload.branch} into ${event.payload.into}`;
    default:
      return null;
  }
}
