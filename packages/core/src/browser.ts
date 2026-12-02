// What the dashboard uses of core: the events and the engine's own reducer (NFR-7).
export * from './events/types.js';
export * from './events/reducer.js';
export * from './events/parse.js';
export { DEFAULT_CONFIG } from './config/schema.js';
export type { RelayConfig, TaskStage } from './config/schema.js';
export type { AgentRole } from './runners/types.js';
export type { Task, TaskGraph } from './graph/schema.js';
