// Settings for the rehearsal, and the checks that stop it before it touches the wrong place.
//
// BASE (the site to rehearse) comes from the environment. Accounts come from
// e2e/.env.rehearsal (never committed; see .env.rehearsal.example). Values already
// set in the environment win over the file. Passwords are never printed.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const E2E_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ROLES = ['admin', 'reviewer', 'approver', 'payer'];

/** KEY=VALUE lines from e2e/.env.rehearsal into process.env (no overriding). */
export function loadEnvFile(file = path.join(E2E_DIR, '.env.rehearsal')) {
  if (!fs.existsSync(file)) return false;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
  return true;
}

// A Vercel Preview: <project>-git-<branch>-<team>.vercel.app, or <project>-<9-character hash>-<team>.vercel.app.
// A Production domain (<project>.vercel.app, <project>-<team>.vercel.app or a custom domain) does not match.
const PREVIEW = /^[a-z0-9-]+-(git-[a-z0-9-]+|(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{9})-[a-z0-9-]+\.vercel\.app$/;

/** Why BASE may not be rehearsed against, or null when it may. */
export function baseProblem(base) {
  if (!base) return 'BASE is not set. Set it to http://localhost:<port> or a Vercel Preview URL.';
  let url;
  try {
    url = new URL(base);
  } catch {
    return `BASE is not a URL: ${base}`;
  }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (local) {
    if (url.port === '4000') return 'BASE is port 4000: that is your own development server. Start a separate local demo server on another port.';
    return null;
  }
  if (url.protocol !== 'https:') return `A Vercel Preview is served over https: ${url.origin}`;
  if (!PREVIEW.test(url.hostname)) return `${url.hostname} is neither localhost nor a Vercel Preview URL (it needs "-git-" or a deployment hash and must end in .vercel.app).`;
  return null;
}

export const isLocal = (base) => ['localhost', '127.0.0.1'].includes(new URL(base).hostname);

/** The four accounts; a missing value is reported by name, never by value. */
export function accounts() {
  const out = {};
  const missing = [];
  for (const role of ROLES) {
    const key = `REHEARSAL_${role.toUpperCase()}`;
    const email = process.env[`${key}_EMAIL`];
    const password = process.env[`${key}_PASSWORD`];
    if (!email) missing.push(`${key}_EMAIL`);
    if (!password) missing.push(`${key}_PASSWORD`);
    out[role] = { email, password };
  }
  return { accounts: out, missing };
}

/** Headers every request carries: the Vercel protection bypass, when a token is set. */
export function extraHeaders() {
  const token = process.env.VERCEL_BYPASS_TOKEN;
  return token ? { 'x-vercel-protection-bypass': token, 'x-vercel-set-bypass-cookie': 'true' } : {};
}

/** The site's own access password (ACCESS_PASSWORD), sent as HTTP basic auth when set. */
export function httpCredentials() {
  const password = process.env.REHEARSAL_ACCESS_PASSWORD;
  return password ? { username: 'rehearsal', password } : undefined;
}

/** Print why the rehearsal will not run, and stop (in the config, before anything has started). */
export function refuse(reason) {
  console.error(`\nRehearsal refused: ${reason}\n`);
  process.exit(1);
}

/** The same from the global setup: an error with only the reason, which stops the run before any test. */
export function refusal(reason) {
  const e = new Error(`Rehearsal refused: ${reason}`);
  e.stack = e.message;
  return e;
}
