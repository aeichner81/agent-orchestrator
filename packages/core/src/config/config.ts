import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_FILE, DEFAULT_CONFIG, RelayConfigSchema, type RelayConfig } from './schema.js';

export * from './schema.js';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Objects merge key by key. Everything else, including arrays, is replaced. */
function merge(base: Json, override: Json): Json {
  const result: Json = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const current = result[key];
    result[key] = isObject(current) && isObject(value) ? merge(current, value) : value;
  }
  return result;
}

function applyFile(config: RelayConfig, file: string): RelayConfig {
  if (!existsSync(file)) return config;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${(error as Error).message}`, { cause: error });
  }
  if (!isObject(parsed)) throw new Error(`${file} must contain a JSON object`);

  const result = RelayConfigSchema.safeParse(merge(config, parsed));
  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`,
    );
    throw new Error(`Invalid settings in ${file}:\n${issues.join('\n')}`);
  }
  return result.data;
}

/** Built-in defaults, then Relay's own relay.config.json, then the target's (AC-31). */
export function loadConfig(options: { relayRoot: string; targetDir: string }): RelayConfig {
  const relayDefaults = applyFile(DEFAULT_CONFIG, join(options.relayRoot, CONFIG_FILE));
  return applyFile(relayDefaults, join(options.targetDir, CONFIG_FILE));
}
