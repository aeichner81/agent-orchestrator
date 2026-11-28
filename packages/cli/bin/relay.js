#!/usr/bin/env node
// Committed shim so `npm install` can link `relay` before the first build.
import('../dist/bin.js').catch((error) => {
  if (error && error.code === 'ERR_MODULE_NOT_FOUND') {
    console.error('Relay could not load its build. Run `npm run build` first.');
    console.error(error.message);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});
