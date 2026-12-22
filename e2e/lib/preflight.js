// Global setup: before any browser opens, ask the server what it is. The rehearsal
// deletes everything (Load demo month), so it refuses a Production deployment.
//
// /api/status (signed in) says whether Reset and Load demo month are allowed here:
// they are refused on a Vercel Production deployment, with APP_ENV=production, or
// with DEMO_MODE off (server/src/services/demoReset.js). Any of those stops the run.

import { baseProblem, accounts, extraHeaders, httpCredentials, refusal } from './env.js';

const refuse = (reason) => {
  throw refusal(reason);
};

export default async function preflight() {
  const base = process.env.BASE;
  const problem = baseProblem(base);
  if (problem) refuse(problem);
  const { accounts: acc, missing } = accounts();
  if (missing.length) refuse(`fill these in e2e/.env.rehearsal: ${missing.join(', ')}`);

  const creds = httpCredentials();
  const headers = {
    ...extraHeaders(),
    ...(creds ? { authorization: `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}` } : {}),
  };
  const call = async (method, url, { body, cookie } = {}) => {
    try {
      return await fetch(new URL(url, base), {
        method,
        redirect: 'manual',
        headers: { ...headers, ...(body ? { 'content-type': 'application/json', 'x-foa-request': '1', origin: new URL(base).origin } : {}), ...(cookie ? { cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      refuse(`${new URL(url, base).origin} cannot be reached (${e.cause?.code || e.message}).`);
    }
  };

  const health = await call('GET', '/api/health');
  if (health.status === 401) refuse('the site asks for a password: set REHEARSAL_ACCESS_PASSWORD (its ACCESS_PASSWORD) in e2e/.env.rehearsal.');
  if (health.status === 403 || [301, 302, 307, 308].includes(health.status))
    refuse('Vercel Deployment Protection is on: set VERCEL_BYPASS_TOKEN (Project Settings > Deployment Protection > Protection Bypass for Automation).');
  if (!health.ok) refuse(`/api/health answered ${health.status}.`);
  const h = await health.json().catch(() => ({}));
  if (h.database !== 'connected') refuse('/api/health says the database is not connected.');

  const login = await call('POST', '/api/auth/login', { body: { email: acc.admin.email, password: acc.admin.password } });
  if (!login.ok) refuse(`the administrator account could not sign in (HTTP ${login.status}). Check REHEARSAL_ADMIN_EMAIL and REHEARSAL_ADMIN_PASSWORD.`);
  const cookie = (login.headers.getSetCookie?.() || [login.headers.get('set-cookie')])
    .filter(Boolean)
    .map((c) => c.split(';')[0])
    .join('; ');
  const status = await call('GET', '/api/status', { cookie });
  if (!status.ok) refuse(`/api/status answered ${status.status}.`);
  const s = await status.json();
  if (s.demoReset !== true)
    refuse(
      'this server does not allow Load demo month: it is a Production deployment (VERCEL_ENV or APP_ENV is production) or DEMO_MODE is off. The rehearsal deletes everything, so it only runs on a demo deployment.',
    );
  process.env.REHEARSAL_AI = s.reader?.mode === 'groq' ? 'on' : 'off';
  console.log(`Rehearsing ${new URL(base).origin} (demo mode, AI reader ${process.env.REHEARSAL_AI}).`);
}
