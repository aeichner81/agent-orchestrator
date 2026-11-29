import { afterAll, afterEach } from 'vitest';
import { assertNoViolations, installTrap } from './support/trap.js';

installTrap();

afterEach(() => assertNoViolations());
afterAll(() => assertNoViolations());
