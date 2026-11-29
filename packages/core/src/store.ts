import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** The only way the engine touches files, so that tests can run in memory. */
export interface Store {
  /** Returns null if the file doesn't exist. */
  readText(path: string): Promise<string | null>;
  /** Replaces the file in one step, creating folders as needed. */
  writeText(path: string, content: string): Promise<void>;
  appendText(path: string, content: string): Promise<void>;
}

// Windows can refuse a rename for a moment while a scanner or editor has the target open.
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt >= 10 || !RETRY_CODES.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 10));
    }
  }
}

export class NodeStore implements Store {
  async readText(path: string): Promise<string | null> {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async writeText(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, content, 'utf8');
    await renameWithRetry(temporary, path);
  }

  async appendText(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, content, 'utf8');
  }
}

const normalise = (path: string) => path.replaceAll('\\', '/');

export class MemoryStore implements Store {
  readonly files = new Map<string, string>();

  async readText(path: string): Promise<string | null> {
    return this.files.get(normalise(path)) ?? null;
  }

  async writeText(path: string, content: string): Promise<void> {
    this.files.set(normalise(path), content);
  }

  async appendText(path: string, content: string): Promise<void> {
    const key = normalise(path);
    this.files.set(key, (this.files.get(key) ?? '') + content);
  }
}
