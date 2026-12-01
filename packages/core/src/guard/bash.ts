// Checks shell command text. It matches what a command says, not what its programs do.
import { PROTECTED_AT_ROOT, type RepoPaths } from './paths.js';
import { parseShell, type Command, type Pipeline, type Word } from './shell.js';

const ENV_NAME = /(^|[\\/=:\s"'<>@(,{])\.env($|rc\b|[^A-Za-z0-9_])/i;
export const mentionsEnvFile = (text: string) => ENV_NAME.test(text);

function globToRegex(glob: string): RegExp {
  const source = glob
    .replace(/[.+^${}()|\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${source}$`, 'i');
}

const lastSegment = (path: string) => path.split(/[\\/]/).at(-1) ?? '';

/** A glob such as .e* that the shell could expand to a .env file. */
function globReachesEnv(word: Word): boolean {
  const name = lastSegment(word.value);
  if (!word.glob || !name.startsWith('.')) return false;
  try {
    const pattern = globToRegex(name);
    return ['.env', '.env.local', '.envrc'].some((candidate) => pattern.test(candidate));
  } catch {
    return true;
  }
}

const DOWNLOADERS = new Set(['curl', 'wget']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const INTERPRETERS = new Set([
  ...SHELLS, 'source', '.', 'eval', 'node', 'python', 'python3', 'perl', 'ruby', 'php', 'iex',
]);
const UNCHECKABLE = new Set(['powershell', 'pwsh', 'cmd']);
const KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}', 'fi', 'done']);
const WRAPPERS = new Set([
  'env', 'command', 'builtin', 'nohup', 'time', 'nice', 'stdbuf', 'sudo', 'timeout', 'xargs', 'exec',
]);

const programName = (value: string) => lastSegment(value).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');

interface Program {
  name: string;
  nameWord: Word;
  args: Word[];
  viaXargs: boolean;
}

/** Skips keywords, VAR=value and wrappers such as timeout, to find what really runs. */
function findProgram(words: Word[]): Program | null {
  let i = 0;
  let viaXargs = false;
  while (i < words.length) {
    const word = words[i] as Word;
    const name = programName(word.value);
    if (KEYWORDS.has(word.value) || /^[A-Za-z_]\w*=/.test(word.value)) {
      i++;
    } else if (WRAPPERS.has(name) && i + 1 < words.length) {
      if (name === 'xargs') viaXargs = true;
      i++;
      while (words[i]?.value.startsWith('-')) i += /^-[nIPLdus]$/.test(words[i]!.value) ? 2 : 1;
      if (name === 'timeout') i++;
    } else {
      return { name, nameWord: word, args: words.slice(i + 1), viaXargs };
    }
  }
  return null;
}

const operands = (args: Word[]) => {
  const end = args.findIndex((a) => a.value === '--');
  const before = end < 0 ? args : args.slice(0, end);
  const after = end < 0 ? [] : args.slice(end + 1);
  return [...before.filter((a) => !a.value.startsWith('-')), ...after];
};

interface Walk {
  paths: RepoPaths;
  /** After a cd, relative paths can no longer be worked out. */
  moved: boolean;
}

function targetProblem(walk: Walk, word: Word): string | null {
  if (word.dynamic) return `the path ${word.value} can't be worked out`;
  if (walk.moved && !walk.paths.isAbsolute(word.value)) {
    return `the path ${word.value} can't be worked out after cd`;
  }
  if (!word.glob) return walk.paths.writeProblem(word.value);

  const segments = word.value.split(/[\\/]/);
  const first = segments.findIndex((s) => /[*?[]/.test(s));
  const globbed = segments.slice(first);
  if (globbed.some((s) => s.startsWith('.'))) return `the pattern ${word.value} is too wide to check`;
  const base = segments.slice(0, first).join('/') || (walk.paths.isAbsolute(word.value) ? '/' : '.');
  const problem = walk.paths.folderProblem(base);
  if (problem) return problem;
  const atRoot = walk.paths.resolve(base) === walk.paths.resolve('.');
  const pattern = globToRegex((globbed[0] as string).replace(/\[[^\]]*\]/g, '?'));
  return atRoot && globbed.length === 1 && PROTECTED_AT_ROOT.some((name) => pattern.test(name))
    ? `the pattern ${word.value} would include protected files`
    : null;
}

function firstProblem(walk: Walk, words: Word[]): string | null {
  for (const word of words) {
    const problem = targetProblem(walk, word);
    if (problem) return problem;
  }
  return null;
}

function checkGit(args: Word[]): string | null {
  let i = 0;
  while (args[i]?.value.startsWith('-')) {
    const flag = args[i]!.value;
    if (flag === '-c' && /^alias\./i.test(args[i + 1]?.value ?? '')) return 'git aliases are blocked';
    i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(flag) ? 2 : 1;
  }
  const subcommand = args[i];
  if (!subcommand) return null;
  if (subcommand.dynamic) return "the git subcommand can't be worked out";
  const rest = args.slice(i + 1).map((a) => a.value);
  const name = subcommand.value.toLowerCase();
  if (name === 'push' || name === 'send-pack') return 'git push is blocked';
  if ((name === 'subtree' || name === 'lfs') && rest.includes('push')) return 'git push is blocked';
  if (name === 'config' && rest.some((a) => /^alias\./i.test(a))) return 'git aliases are blocked';
  return null;
}

function checkDelete(walk: Walk, program: Program): string | null {
  const recursive = program.args.some(
    (a) => a.value === '--recursive' || /^-[A-Za-z]*[rR]/.test(a.value),
  );
  if (program.viaXargs) return `the files that ${program.name} would delete can't be worked out`;
  const problem = firstProblem(walk, operands(program.args));
  return problem ? `${recursive ? 'recursive delete' : 'delete'} blocked: ${problem}` : null;
}

function checkFind(walk: Walk, args: Word[], depth: number): string | null {
  const acts = args.findIndex((a) => ['-delete', '-exec', '-execdir', '-ok', '-okdir'].includes(a.value));
  if (acts < 0) return null;
  const expression = args.findIndex((a) => /^[-(!]/.test(a.value));
  for (const start of args.slice(0, expression)) {
    if (start.dynamic || (walk.moved && !walk.paths.isAbsolute(start.value))) {
      return `the folder ${start.value} can't be worked out`;
    }
    const problem = walk.paths.folderProblem(start.value);
    if (problem) return `find would change files: ${problem}`;
  }
  if (args[acts]!.value === '-delete') return null;
  const inner = args.slice(acts + 1).filter((a) => !['{}', ';', '+'].includes(a.value));
  return inner.length > 0 ? checkCommand(walk, { words: inner, redirects: [] }, depth + 1) : null;
}

function checkProgram(walk: Walk, program: Program, depth: number): string | null {
  const { name, nameWord, args } = program;
  if ((nameWord.dynamic || nameWord.glob) && !['[', '[['].includes(nameWord.value)) {
    return `the command ${nameWord.value} can't be worked out`;
  }
  if (UNCHECKABLE.has(name)) return `${name} commands can't be checked`;
  if (name === 'cd' || name === 'pushd' || name === 'popd') {
    walk.moved = true;
    return null;
  }
  if (name === 'git') return checkGit(args);
  if (name === 'find') return checkFind(walk, args, depth);
  if (['rm', 'rmdir', 'unlink', 'shred'].includes(name)) return checkDelete(walk, program);

  if (SHELLS.has(name)) {
    const flag = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a.value));
    const script = flag < 0 ? undefined : args[flag + 1];
    if (!script) return null;
    return script.dynamic ? "the script can't be worked out" : checkText(walk, script.value, depth + 1);
  }
  if (name === 'eval') {
    if (args.some((a) => a.dynamic)) return "what eval would run can't be worked out";
    return checkText(walk, args.map((a) => a.value).join(' '), depth + 1);
  }

  if (['tee', 'touch', 'mkdir', 'truncate', 'mv', 'ln'].includes(name)) {
    return firstProblem(walk, operands(args));
  }
  if (name === 'cp' || name === 'install') return firstProblem(walk, operands(args).slice(-1));
  if (name === 'chmod' || name === 'chown') return firstProblem(walk, operands(args).slice(1));
  if (name === 'sed' && args.some((a) => /^(-[A-Za-z]*i|--in-place)/.test(a.value))) {
    const scripted = args.some((a) => a.value === '-e' || a.value === '-f');
    return firstProblem(walk, operands(args).slice(scripted ? 0 : 1));
  }
  if (name === 'dd') {
    const output = args.find((a) => a.value.startsWith('of='));
    return output ? targetProblem(walk, { ...output, value: output.value.slice(3) }) : null;
  }
  return null;
}

function checkCommand(walk: Walk, command: Command, depth: number): string | null {
  const all = [...command.words, ...command.redirects.map((r) => r.target)];
  for (const word of all) {
    if (mentionsEnvFile(word.value) || globReachesEnv(word)) return '.env files are blocked';
    for (const sub of word.subs) {
      const problem = checkText({ ...walk }, sub, depth + 1);
      if (problem) return problem;
    }
  }

  for (const { op, target } of command.redirects) {
    if (!op.includes('>')) continue;
    // 2>&1 and >&2 copy a descriptor. They don't write a file.
    if (op.endsWith('&') && /^(\d+|-)$/.test(target.value)) continue;
    if (target.value === '/dev/null') continue;
    const problem = targetProblem(walk, target);
    if (problem) return `redirect blocked: ${problem}`;
  }

  const program = findProgram(command.words);
  if (!program) return null;
  const runsText = INTERPRETERS.has(program.name);
  if (runsText && all.some((w) => w.subs.some((s) => /\b(curl|wget)\b/i.test(s)))) {
    return 'running a download in a shell is blocked';
  }
  return checkProgram(walk, program, depth);
}

function downloadIntoShell(pipeline: Pipeline): boolean {
  const names = pipeline.map((command) => findProgram(command.words)?.name ?? '');
  const download = names.findIndex((name) => DOWNLOADERS.has(name));
  return download >= 0 && names.slice(download + 1).some((name) => INTERPRETERS.has(name));
}

function checkText(walk: Walk, text: string, depth: number): string | null {
  if (depth > 4) return 'the command is nested too deeply to check';
  let pipelines: Pipeline[];
  try {
    pipelines = parseShell(text);
  } catch (error) {
    return `the command can't be checked: ${(error as Error).message}`;
  }
  for (const pipeline of pipelines) {
    if (downloadIntoShell(pipeline)) return 'piping a download into a shell is blocked';
    for (const command of pipeline) {
      const problem = checkCommand(walk, command, depth);
      if (problem) return problem;
    }
  }
  return null;
}

export function checkShellCommand(paths: RepoPaths, command: string): string | null {
  return checkText({ paths, moved: false }, command, 0);
}
