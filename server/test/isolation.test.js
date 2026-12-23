// The tests do not depend on a developer's server/.env (test-support/isolate.js):
// every setting the server reads is fixed before any test file loads, so a value
// in .env (or the shell) can never reach a test.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_SETTINGS } from '../test-support/isolate.js';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const files = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(path.join(dir, d.name)) : d.name.endsWith('.js') ? [path.join(dir, d.name)] : []));

test('every setting the server reads is fixed for the tests', () => {
  const read = new Set();
  for (const f of files(src)) for (const m of fs.readFileSync(f, 'utf8').matchAll(/process\.env\.([A-Z0-9_]+)/g)) read.add(m[1]);
  assert.ok(read.size > 50, `found ${read.size}`);
  const missing = [...read].filter((name) => !Object.hasOwn(TEST_SETTINGS, name)).sort();
  assert.deepEqual(missing, [], 'add these to test-support/isolate.js');
  // Read by name only: no process.env[variable] lookups that this check would miss.
  for (const f of files(src)) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /process\.env\[/, path.relative(src, f));
});

test('the settings are in force before the server code loads', async () => {
  for (const [name, value] of Object.entries(TEST_SETTINGS)) assert.equal(process.env[name], value, name);
  const { config } = await import('../src/config.js');
  assert.equal(config.companyName, 'Meridian Logistics Pty Ltd', 'the default, not .env');
  assert.equal(config.groqApiKey, '');
  assert.equal(config.timeZone, 'Australia/Sydney');
  assert.equal(config.demoMode, true);
});
