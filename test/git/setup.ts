import { afterAll, afterEach } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertNoViolations, installTrap } from '../support/trap.js';

// Keeps these tests away from the machine's own Git settings, and from every network protocol.
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = join(tmpdir(), 'relay-tests-no-gitconfig');
process.env.GIT_ALLOW_PROTOCOL = '';
process.env.GIT_TERMINAL_PROMPT = '0';

installTrap({ allowLocalGit: true });

afterEach(() => assertNoViolations());
afterAll(() => assertNoViolations());
