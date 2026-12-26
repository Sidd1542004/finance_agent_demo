// Global setup: before any browser opens, ask the server what it is. The rehearsal
// deletes everything (Load demo month), so it refuses a Production deployment.
//
// Every request carries the Vercel protection bypass (when VERCEL_BYPASS_TOKEN is set).
// Vercel may answer the first one with a redirect that sets its bypass cookie: that is
// followed, keeping the cookie. Vercel Deployment Protection is recognised only from
// Vercel's own answer (its "Authentication Required" page, or a redirect to its sign-in),
// never from a 401 the app itself sends.
//
// /api/health says only whether the database is connected. /api/status (signed in as
// the administrator) says whether Reset and Load demo month are allowed here: they are
// refused on a Vercel Production deployment, with APP_ENV=production, or with
// DEMO_MODE off (server/src/services/demoReset.js). Any of those stops the run.

import { baseProblem, accounts, extraHeaders, httpCredentials, refusal } from './env.js';

/** The five automation switches in Settings (server/src/services/policySettings.js AUTOMATION_KEYS). */
export const AUTOMATION_KEYS = ['autoSchedulePayments', 'autoRejectDuplicates', 'autoSupplierQueries', 'autoRecheck', 'autoRejectUnmatched'];

const refuse = (reason) => {
  throw refusal(reason);
};

const PROTECTION_PAGE = /Authentication Required|vercel\.com\/sso|Vercel Authentication|_vercel_sso_nonce/i;
const PROTECTION_REDIRECT = /^https:\/\/vercel\.com\/(sso|login)|\/\.well-known\/vercel\/|_vercel_sso/i;

/** Is this Vercel's Deployment Protection answering, not the app? (status, headers, body text) */
export function isVercelProtection(res, body = '') {
  const location = res.headers.get('location') || '';
  if (res.status >= 300 && res.status < 400 && PROTECTION_REDIRECT.test(location)) return true;
  const html = /text\/html/i.test(res.headers.get('content-type') || '');
  return [401, 403].includes(res.status) && html && PROTECTION_PAGE.test(body);
}

const protectionReason = () =>
  process.env.VERCEL_BYPASS_TOKEN
    ? 'Vercel Deployment Protection refused the request although VERCEL_BYPASS_TOKEN is set: check it is this project\'s "Protection Bypass for Automation" secret (Project Settings > Deployment Protection).'
    : 'Vercel Deployment Protection is on: set VERCEL_BYPASS_TOKEN (Project Settings > Deployment Protection > Protection Bypass for Automation).';

export default async function preflight() {
  const base = process.env.BASE;
  const problem = baseProblem(base);
  if (problem) refuse(problem);
  const { accounts: acc, missing } = accounts();
  if (missing.length) refuse(`fill these in e2e/.env.rehearsal: ${missing.join(', ')}`);

  const origin = new URL(base).origin;
  const creds = httpCredentials();
  const headers = {
    ...extraHeaders(),
    ...(creds ? { authorization: `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}` } : {}),
  };
  const jar = new Map(); // cookie name -> value: Vercel's bypass cookie and the session
  const keep = (res) => {
    for (const c of res.headers.getSetCookie?.() || [res.headers.get('set-cookie')].filter(Boolean)) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  };
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

  /** One request; Vercel's bypass-cookie redirects back to this site are followed (at most 3). Returns { res, body }. */
  const call = async (method, url, { body } = {}) => {
    let target = new URL(url, base);
    for (let hop = 0; ; hop++) {
      let res;
      try {
        res = await fetch(target, {
          method,
          redirect: 'manual',
          headers: {
            ...headers,
            ...(body ? { 'content-type': 'application/json', 'x-foa-request': '1', origin } : {}),
            ...(jar.size ? { cookie: cookieHeader() } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        refuse(`${origin} cannot be reached (${e.cause?.code || e.message}).`);
      }
      keep(res);
      const text = await res.text().catch(() => '');
      if (isVercelProtection(res, text)) refuse(protectionReason());
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location && hop < 3) {
        const next = new URL(location, target);
        if (next.origin === origin) {
          target = next;
          continue;
        }
        refuse(`${target.pathname} redirected to ${next.origin}, which is not the site being rehearsed.`);
      }
      return { res, text, json: () => JSON.parse(text) };
    }
  };

  const health = await call('GET', '/api/health');
  if (health.res.status === 401) refuse('the site asks for a password: set REHEARSAL_ACCESS_PASSWORD (its ACCESS_PASSWORD) in e2e/.env.rehearsal.');
  if (!health.res.ok) refuse(`/api/health answered ${health.res.status}.`);
  let h = {};
  try {
    h = health.json();
  } catch {
    refuse('/api/health did not answer with JSON: BASE may not point at this app.');
  }
  if (h.database !== 'connected') refuse('/api/health says the database is not connected.');

  const login = await call('POST', '/api/auth/login', { body: { email: acc.admin.email, password: acc.admin.password } });
  if (!login.res.ok) refuse(`the administrator account could not sign in (HTTP ${login.res.status}). Check REHEARSAL_ADMIN_EMAIL and REHEARSAL_ADMIN_PASSWORD.`);
  const status = await call('GET', '/api/status');
  if (status.res.status === 401)
    refuse('/api/status answered 401 after the administrator signed in: the sign-in cookie was not kept (is BASE the same origin the app sets its cookie for?).');
  if (!status.res.ok) refuse(`/api/status answered ${status.res.status}.`);
  const s = status.json();
  if (s.demoReset !== true)
    refuse(
      'this server does not allow Load demo month: it is a Production deployment (VERCEL_ENV or APP_ENV is production) or DEMO_MODE is off. The rehearsal deletes everything, so it only runs on a demo deployment.',
    );
  process.env.REHEARSAL_AI = s.reader?.mode === 'groq' ? 'on' : 'off';
  // What the agent does on its own (Settings): all five switches on, all off, or a mix. And whether its readings
  // are trusted enough for it to act: the AI reader is on, or the confidence floor is at or under 90%.
  const policy = await call('GET', '/api/settings/policy');
  let fields = [];
  try {
    fields = policy.res.ok ? policy.json().fields || [] : [];
  } catch {
    fields = [];
  }
  const value = (key) => fields.find((f) => f.key === key)?.value;
  const switches = AUTOMATION_KEYS.map(value);
  process.env.REHEARSAL_AUTOMATION = switches.every((v) => v === true) ? 'on' : switches.every((v) => v !== true) ? 'off' : 'mixed';
  const floor = Number(value('confidenceFloor'));
  if (Number.isFinite(Number(value('autoScheduleMaxAmount')))) process.env.REHEARSAL_AUTO_LIMIT = String(value('autoScheduleMaxAmount'));
  if (Array.isArray(value('slipRecorderRoles'))) process.env.REHEARSAL_SLIP_ROLES = value('slipRecorderRoles').join(',');
  process.env.REHEARSAL_TRUSTED = process.env.REHEARSAL_AI === 'on' || (Number.isFinite(floor) && floor <= 90) ? 'yes' : 'no';
  if (process.env.REHEARSAL_AUTOMATION === 'mixed')
    refuse("some of the agent's automations are on and some off (Settings). Turn them all on or all off: the rehearsal expects one or the other.");
  console.log(
    `Rehearsing ${origin} (demo mode, AI reader ${process.env.REHEARSAL_AI}, agent automations ${process.env.REHEARSAL_AUTOMATION}, readings ${process.env.REHEARSAL_TRUSTED === 'yes' ? 'trusted' : 'not trusted'}).`,
  );
}
