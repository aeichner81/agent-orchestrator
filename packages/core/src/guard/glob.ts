// A small glob matcher for testPaths. Paths are relative to the repo and use "/" only.
// "**/" is any number of folders (also none), "**" is anything, "*" and "?" stay inside one name.

const escape = (text: string) => text.replace(/[.+^${}()|[\]\\]/g, '\\$&');

export function globToRegExp(pattern: string, ignoreCase: boolean): RegExp {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const rest = pattern.slice(i);
    if (rest.startsWith('**/')) {
      source += '(?:.*/)?';
      i += 2;
    } else if (rest.startsWith('**')) {
      source += '.*';
      i += 1;
    } else if (rest[0] === '*') source += '[^/]*';
    else if (rest[0] === '?') source += '[^/]';
    else source += escape(rest[0] as string);
  }
  return new RegExp(`^${source}$`, ignoreCase ? 'i' : '');
}

export const matchesAny = (patterns: string[], path: string, ignoreCase: boolean): boolean =>
  patterns.some((pattern) => globToRegExp(pattern.replace(/^\.\//, ''), ignoreCase).test(path));
