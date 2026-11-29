import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

export const AgentDefinitionSchema = z.strictObject({
  name: z.string().min(1),
  role: z.string().min(1),
  model: z.string().min(1),
  allowedTools: z.array(z.string().min(1)),
  maxTurns: z.int().min(1),
  maxBudgetUsd: z.number().positive(),
  systemPrompt: z.string().min(1),
});

export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/;

function parseAgentFile(file: string): AgentDefinition {
  const match = FRONTMATTER.exec(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!match) throw new Error(`${file}: missing frontmatter between "---" lines`);

  let frontmatter: unknown;
  try {
    frontmatter = parseYaml(match[1] ?? '');
  } catch (error) {
    throw new Error(`${file}: invalid frontmatter: ${(error as Error).message}`, { cause: error });
  }

  const result = AgentDefinitionSchema.safeParse({
    ...(frontmatter as object),
    systemPrompt: (match[2] ?? '').trim(),
  });
  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`,
    );
    throw new Error(`${file}: invalid agent definition:\n${issues.join('\n')}`);
  }

  // A file replaces the agent of the same name, so the two names have to agree.
  if (result.data.name !== basename(file, '.md')) {
    throw new Error(`${file}: the name "${result.data.name}" must match the file name`);
  }
  return result.data;
}

function readFolder(dir: string): AgentDefinition[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => parseAgentFile(join(dir, name)));
}

/** Relay's defaults, with the target's `.relay/agents/` replacing or adding by name (AC-30). */
export function loadAgents(options: {
  relayRoot: string;
  targetDir: string;
}): Record<string, AgentDefinition> {
  const all = [
    ...readFolder(join(options.relayRoot, 'agents')),
    ...readFolder(join(options.targetDir, '.relay', 'agents')),
  ];
  return Object.fromEntries(all.map((agent) => [agent.name, agent]));
}
