// AC-9: `npm test` makes zero network calls. The test setup traps every route out.
import childProcess, { exec, execFile, execFileSync, execSync, fork, spawn, spawnSync } from 'node:child_process';
import dgram, { createSocket } from 'node:dgram';
import dns, { lookup } from 'node:dns';
import { lookup as lookupAsync } from 'node:dns/promises';
import http, { get as httpGet, request as httpRequest } from 'node:http';
import http2 from 'node:http2';
import https, { request as httpsRequest } from 'node:https';
import net, { connect as netConnect, createConnection } from 'node:net';
import tls, { connect as tlsConnect } from 'node:tls';
import { describe, expect, it } from 'vitest';
import { assertNoViolations, takeViolations } from './support/trap.js';

const attempts: Array<[string, () => unknown]> = [
  ['fetch', () => fetch('http://example.invalid')],
  ['http.request (named)', () => httpRequest('http://example.invalid')],
  ['http.get (named)', () => httpGet('http://example.invalid')],
  ['http.request (default)', () => http.request('http://example.invalid')],
  ['https.request (named)', () => httpsRequest('https://example.invalid')],
  ['https.get (default)', () => https.get('https://example.invalid')],
  ['http2.connect', () => http2.connect('https://example.invalid')],
  ['net.connect (named)', () => netConnect(80, 'example.invalid')],
  ['net.createConnection (named)', () => createConnection(80, 'example.invalid')],
  ['net.Socket#connect', () => new net.Socket().connect(80, 'example.invalid')],
  ['net.Server#listen', () => net.createServer().listen(0)],
  ['tls.connect (named)', () => tlsConnect(443, 'example.invalid')],
  ['tls.connect (default)', () => tls.connect(443, 'example.invalid')],
  ['dns.lookup (named)', () => lookup('example.invalid', () => {})],
  ['dns.resolve (default)', () => dns.resolve('example.invalid', () => {})],
  ['dns/promises lookup', () => lookupAsync('example.invalid')],
  ['dns.Resolver#resolve4', () => new dns.Resolver().resolve4('example.invalid', () => {})],
  ['dgram.createSocket (named)', () => createSocket('udp4')],
  ['dgram.createSocket (default)', () => dgram.createSocket('udp4')],
  ['spawn', () => spawn('node', ['-v'])],
  ['spawnSync', () => spawnSync('node', ['-v'])],
  ['exec', () => exec('node -v')],
  ['execSync', () => execSync('node -v')],
  ['execFile', () => execFile('node', ['-v'])],
  ['execFileSync', () => execFileSync('node', ['-v'])],
  ['fork', () => fork('nothing.js')],
  ['spawn (default)', () => childProcess.spawn('node', ['-v'])],
];

describe('AC-9: network and child-process trap', () => {
  it.each(attempts)('blocks %s', (_name, attempt) => {
    expect(attempt).toThrow(/blocked in tests \(AC-9\)/);
    expect(takeViolations()).toHaveLength(1);
  });

  it('still fails a test whose code swallows the error', async () => {
    try {
      await fetch('http://example.invalid');
    } catch {
      // swallowed on purpose
    }
    // assertNoViolations drains, so the global afterEach doesn't fail this test too.
    expect(() => assertNoViolations()).toThrow(/fetch/);
    expect(takeViolations()).toHaveLength(0);
  });
});
