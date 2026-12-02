// AC-9: blocks every way out of the test process: sockets, DNS, HTTP and child processes.
import { createRequire, syncBuiltinESMExports } from 'node:module';

const require = createRequire(import.meta.url);

// Kept on globalThis so the setup file and the tests share one list.
const store = globalThis as typeof globalThis & { __relayViolations?: string[] };
const violations = (store.__relayViolations ??= []);

export function takeViolations(): string[] {
  return violations.splice(0);
}

/** Fails if anything was blocked, even when the code under test swallowed the error. */
export function assertNoViolations(): void {
  const found = takeViolations();
  if (found.length > 0) {
    throw new Error(`Blocked network or process access (AC-9): ${found.join(', ')}`);
  }
}

function blocker(label: string) {
  // A normal function, so that `new X()` on a blocked constructor also throws our error.
  return function blocked(): never {
    violations.push(label);
    throw new Error(`${label} is blocked in tests (AC-9)`);
  };
}

function block(target: object, label: string, names: string[]): void {
  const record = target as Record<string, unknown>;
  for (const name of names) {
    if (typeof record[name] === 'function') record[name] = blocker(`${label}.${name}`);
  }
}

const DNS_QUERIES = [
  'lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa',
  'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa',
  'resolveSrv', 'resolveTxt', 'reverse',
];

// D36: Git subcommands that stay on this machine. Anything that can reach a remote is absent.
const LOCAL_GIT = new Set([
  'init', 'status', 'add', 'commit', 'switch', 'checkout', 'branch', 'rev-parse', 'merge-base',
  'log', 'show', 'diff', 'config', 'for-each-ref', 'show-ref', 'symbolic-ref', 'rev-list',
  'worktree', 'merge', '--version',
]);
const SAFE_SETTINGS =
  /^(core\.hooksPath|core\.fsmonitor|core\.autocrlf|commit\.gpgsign|user\.name|user\.email)=/;

function isLocalGit(file: unknown, args: unknown): boolean {
  if (file !== 'git' || !Array.isArray(args)) return false;
  let i = 0;
  while (args[i] === '-c' || args[i] === '-C') {
    if (args[i] === '-c' && !SAFE_SETTINGS.test(String(args[i + 1]))) return false;
    i += 2;
  }
  return LOCAL_GIT.has(String(args[i]));
}

function allowLocalGit(target: Record<string, unknown>, names: string[]): void {
  for (const name of names) {
    const original = target[name] as (...args: unknown[]) => unknown;
    const refuse = blocker(`child_process.${name}`);
    target[name] = (...args: unknown[]) =>
      isLocalGit(args[0], args[1]) ? original(...args) : refuse();
  }
}

export function installTrap(options: { allowLocalGit?: boolean } = {}): void {
  const dns = require('node:dns');
  const net = require('node:net');
  const childProcess = require('node:child_process');

  block(globalThis, 'global', ['fetch', 'WebSocket', 'EventSource']);
  block(require('node:http'), 'http', ['request', 'get']);
  block(require('node:https'), 'https', ['request', 'get']);
  block(require('node:http2'), 'http2', ['connect']);
  block(net, 'net', ['connect', 'createConnection']);
  block(net.Socket.prototype, 'net.Socket', ['connect']);
  block(net.Server.prototype, 'net.Server', ['listen']);
  block(require('node:tls'), 'tls', ['connect']);
  block(require('node:dgram'), 'dgram', ['createSocket']);
  block(dns, 'dns', DNS_QUERIES);
  block(dns.promises, 'dns.promises', DNS_QUERIES);
  block(dns.Resolver.prototype, 'dns.Resolver', DNS_QUERIES);
  block(dns.promises.Resolver.prototype, 'dns.promises.Resolver', DNS_QUERIES);
  const starters = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const forGit = options.allowLocalGit ? ['execFile', 'execFileSync'] : [];
  allowLocalGit(childProcess, forGit);
  block(childProcess, 'child_process', starters.filter((name) => !forGit.includes(name)));

  // Makes `import { spawn } from 'node:child_process'` see the patched functions too.
  syncBuiltinESMExports();
}
