// Splits a shell command into pipelines of words, well enough to check it. It is not a shell:
// anything it can't read throws, and the guard blocks the call.

export interface Word {
  value: string;
  /** Holds a variable, substitution, ~ or brace list, so its real value is unknown. */
  dynamic: boolean;
  /** Holds an unquoted *, ? or [. */
  glob: boolean;
  /** Commands run to build this word, from $(...), backticks or <(...). */
  subs: string[];
}

export interface Redirect {
  op: string;
  target: Word;
}

export interface Command {
  words: Word[];
  redirects: Redirect[];
}

export type Pipeline = Command[];

class Unreadable extends Error {}

/** Returns the index of the ")" that closes the "(" just before `from`. */
function closingParen(text: string, from: number): number {
  let depth = 1;
  let quote = '';
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && quote !== "'") i++;
    else if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  throw new Unreadable('unbalanced brackets');
}

function closing(text: string, character: string, from: number): number {
  const end = text.indexOf(character, from);
  if (end < 0) throw new Unreadable(`unterminated ${character}`);
  return end;
}

export function parseShell(text: string): Pipeline[] {
  const pipelines: Pipeline[] = [];
  let pipeline: Pipeline = [];
  let command: Command = { words: [], redirects: [] };
  let word: Word | null = null;
  let pendingRedirect: string | null = null;

  const current = (): Word => (word ??= { value: '', dynamic: false, glob: false, subs: [] });

  const endWord = () => {
    if (!word) return;
    if (/\{[^{}]*(,|\.\.)[^{}]*\}/.test(word.value)) word.dynamic = true;
    if (pendingRedirect) {
      command.redirects.push({ op: pendingRedirect, target: word });
      pendingRedirect = null;
    } else {
      command.words.push(word);
    }
    word = null;
  };

  const endCommand = () => {
    endWord();
    if (pendingRedirect) throw new Unreadable('a redirect with no target');
    if (command.words.length > 0 || command.redirects.length > 0) pipeline.push(command);
    command = { words: [], redirects: [] };
  };

  const endPipeline = () => {
    endCommand();
    if (pipeline.length > 0) pipelines.push(pipeline);
    pipeline = [];
  };

  const substitution = (from: number, end: number) => {
    const target = current();
    target.dynamic = true;
    target.subs.push(text.slice(from, end));
    target.value += '$()';
  };

  /** Handles $ and backticks, which work both bare and inside double quotes. */
  const expansion = (i: number): number => {
    if (text[i] === '`') {
      const end = closing(text, '`', i + 1);
      substitution(i + 1, end);
      return end;
    }
    if (text[i + 1] === '(') {
      const end = closingParen(text, i + 2);
      substitution(i + 2, end);
      return end;
    }
    if (/[A-Za-z0-9_{?@*#!$-]/.test(text[i + 1] ?? '')) current().dynamic = true;
    current().value += '$';
    return i;
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    const next = text[i + 1] ?? '';

    if (c === "'") {
      const end = closing(text, "'", i + 1);
      current().value += text.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      current();
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\' && '"\\$`\n'.includes(text[i + 1] ?? ' ')) current().value += text[++i];
        else if (text[i] === '$' || text[i] === '`') i = expansion(i);
        else current().value += text[i];
      }
      if (i >= text.length) throw new Unreadable('unterminated "');
    } else if (c === '\\') {
      i++;
      if (next !== '\n' && next !== '\r') current().value += next;
    } else if (c === '$' || c === '`') {
      i = expansion(i);
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
    } else if (c === '#' && !word) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if ((c === '<' || c === '>') && next === '(') {
      const end = closingParen(text, i + 2);
      substitution(i + 2, end);
      i = end;
    } else if (c === '<' && next === '<') {
      throw new Unreadable('here-documents cannot be checked');
    } else if (c === '<' || c === '>' || (c === '&' && next === '>')) {
      // A number directly before the operator is a file descriptor, not an argument.
      const pending = word as Word | null;
      if (pending && /^\d+$/.test(pending.value)) word = null;
      else endWord();
      let op = c;
      while ('>&|'.includes(text[i + 1] ?? ' ')) op += text[++i];
      pendingRedirect = op;
    } else if (c === '|' && next !== '|') {
      if (next === '&') i++;
      endCommand();
    } else if (c === ';' || c === '&' || c === '|' || c === '\n' || c === '(' || c === ')') {
      if ((c === '&' && next === '&') || (c === '|' && next === '|')) i++;
      endPipeline();
    } else {
      const target = current();
      if (c === '*' || c === '?' || c === '[') target.glob = true;
      if (c === '~' && target.value === '') target.dynamic = true;
      target.value += c;
    }
  }
  endPipeline();
  return pipelines;
}
