import { realpathSync } from 'node:fs';
import { posix, win32 } from 'node:path';

const PROTECTED_FOLDERS = new Set(['.git', '.claude', '.relay']);
const PROTECTED_FILES = ['.mcp.json', 'relay.config.json', 'spec.md'];

/** Windows ignores trailing dots and spaces in names, so ".env." is ".env". */
const plain = (segment: string) => segment.toLowerCase().replace(/(?<=[^. ])[. ]+$/, '');

export class RepoPaths {
  private readonly path: typeof posix;
  private readonly windows: boolean;
  private readonly realRoot: string;
  private readonly protectedPaths: string[];

  constructor(
    readonly root: string,
    protectedPaths: string[],
    private readonly realpath: (path: string) => string = (path) => realpathSync.native(path),
  ) {
    this.windows = /^[A-Za-z]:[\\/]/.test(root);
    this.path = this.windows ? win32 : posix;
    this.realRoot = this.follow(this.path.resolve(root));
    this.protectedPaths = protectedPaths.map((p) => this.follow(this.resolve(p)));
  }

  resolve(raw: string): string {
    // Git Bash writes C:\x as /c/x.
    const native = this.windows ? raw.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:/') : raw;
    return this.path.resolve(this.root, native);
  }

  isAbsolute(raw: string): boolean {
    return this.path.isAbsolute(raw);
  }

  /** Follows symlinks one folder at a time, so that a path that doesn't exist yet still works. */
  private follow(path: string): string {
    const { root } = this.path.parse(path);
    let result = root;
    for (const segment of path.slice(root.length).split(this.path.sep).filter(Boolean)) {
      const next = this.path.join(result, segment);
      try {
        result = this.realpath(next);
      } catch {
        result = next;
      }
    }
    return result;
  }

  /** The folders and file name below the root, or null if the path isn't inside it. */
  private below(root: string, path: string): string[] | null {
    const relative = this.path.relative(root, path);
    if (relative === '') return [];
    if (relative === '..' || relative.startsWith(`..${this.path.sep}`)) return null;
    return this.path.isAbsolute(relative) ? null : relative.split(this.path.sep);
  }

  /** Windows paths are compared without regard to case. */
  get ignoreCase(): boolean {
    return this.windows;
  }

  /** Where the path really is below the repo, written with "/", or null if it is outside. */
  repoRelative(raw: string): string | null {
    const segments = this.below(this.realRoot, this.follow(this.resolve(raw)));
    return segments ? segments.join('/') : null;
  }

  /** Whether the path is the repo folder or something in it, and not a protected place. */
  folderProblem(raw: string): string | null {
    const lexical = this.resolve(raw);
    const real = this.follow(lexical);
    const places = [
      this.below(this.path.resolve(this.root), lexical),
      this.below(this.realRoot, real),
    ];
    for (const segments of places) {
      if (!segments) return `${raw} is outside the target repo`;
      for (const segment of segments) {
        const name = plain(segment);
        if (segment.includes(':') || /~\d/.test(segment)) return `${raw} uses a name that can't be checked`;
        if (PROTECTED_FOLDERS.has(name) || name.startsWith('.env')) return `${raw} is protected`;
      }
      const file = plain(segments.at(-1) ?? '');
      if (PROTECTED_FILES.includes(file)) return `${raw} is protected`;
    }
    const same = (a: string, b: string) => this.path.relative(a, b) === '';
    return this.protectedPaths.some((p) => same(p, real)) ? `${raw} is protected` : null;
  }

  /** Why a write to this path must be blocked, or null if it may go ahead. */
  writeProblem(raw: string): string | null {
    const isRoot = this.path.relative(this.path.resolve(this.root), this.resolve(raw)) === '';
    return isRoot ? `${raw} is the target repo itself` : this.folderProblem(raw);
  }
}

/** Names that a bare glob in the repo folder must never sweep up. */
export const PROTECTED_AT_ROOT = [...PROTECTED_FILES, 'SPEC.md'];
