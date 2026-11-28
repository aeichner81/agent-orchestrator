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

export function installTrap(): void {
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
  block(childProcess, 'child_process', [
    'spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork',
  ]);

  // Makes `import { spawn } from 'node:child_process'` see the patched functions too.
  syncBuiltinESMExports();
}
