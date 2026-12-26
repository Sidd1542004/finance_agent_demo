// The preflight against stand-in answers: the app's own 401 is not Vercel's protection,
// Vercel's protection page is, the bypass-cookie redirect is followed, and the token
// is sent on every request but never printed.
import test from 'node:test';
import assert from 'node:assert/strict';
import preflight, { isVercelProtection, AUTOMATION_KEYS } from '../lib/preflight.js';

const BASE = 'https://finance-agent-git-feature-x-team.vercel.app';
const TOKEN = 'bypass-secret-0123456789abcdef';

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const vercelPage = () =>
  new Response(
    '<!doctype html><html><head><title>Authentication Required</title></head><body>Vercel Authentication <a href="https://vercel.com/sso-api?url=x">Log in</a></body></html>',
    {
      status: 401,
      headers: { 'content-type': 'text/html; charset=utf-8', server: 'Vercel' },
    },
  );

/** Run the preflight with fetch answered by `answer(path, init, n)`; returns the error (or null), the requests and what was printed. */
async function run(answer, { token = TOKEN } = {}) {
  const saved = { fetch: globalThis.fetch, log: console.log, env: { ...process.env } };
  Object.assign(process.env, { BASE });
  for (const r of ['ADMIN', 'REVIEWER', 'APPROVER', 'PAYER'])
    Object.assign(process.env, { [`REHEARSAL_${r}_EMAIL`]: `${r.toLowerCase()}@x.example`, [`REHEARSAL_${r}_PASSWORD`]: 'pw' });
  delete process.env.REHEARSAL_ACCESS_PASSWORD;
  if (token) process.env.VERCEL_BYPASS_TOKEN = token;
  else delete process.env.VERCEL_BYPASS_TOKEN;
  const requests = [];
  const printed = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), method: init.method, headers: init.headers });
    return answer(new URL(url).pathname, init, requests.length);
  };
  console.log = (...a) => printed.push(a.join(' '));
  try {
    await preflight();
    return { error: null, requests, printed, env: { ...process.env } };
  } catch (error) {
    return { error, requests, printed };
  } finally {
    globalThis.fetch = saved.fetch;
    console.log = saved.log;
    process.env = saved.env;
  }
}

/** A healthy demo Preview: health, sign-in (session cookie), status. */
const healthy = (path, init) => {
  if (path === '/api/health') return json(200, { ok: true, database: 'connected' });
  if (path === '/api/auth/login') return json(200, { user: {} }, { 'set-cookie': 'foa_session=abc; Path=/; HttpOnly; Secure' });
  if (path === '/api/status')
    return /foa_session=abc/.test(init.headers.cookie || '') ? json(200, { demoReset: true, reader: { mode: 'rules' } }) : json(401, { error: 'Sign in first' });
  return json(404, {});
};

test("the app's own 401 (JSON) is the site's password, not Vercel's protection", async () => {
  const { error } = await run((path) => (path === '/api/health' ? json(401, { error: 'Password required' }) : json(404, {})));
  assert.match(error.message, /asks for a password: set REHEARSAL_ACCESS_PASSWORD/);
  assert.doesNotMatch(error.message, /Vercel/);
});

test("Vercel's protection page is recognised, and the token is not in the message", async () => {
  const withToken = await run(() => vercelPage());
  assert.match(withToken.error.message, /Vercel Deployment Protection refused the request although VERCEL_BYPASS_TOKEN is set/);
  assert.ok(!withToken.error.message.includes(TOKEN));
  const without = await run(() => vercelPage(), { token: null });
  assert.match(without.error.message, /Vercel Deployment Protection is on: set VERCEL_BYPASS_TOKEN/);
});

test('a redirect to Vercel sign-in is protection; a 401 from /api/status after sign-in is not', async () => {
  const sso = await run(() => new Response(null, { status: 307, headers: { location: 'https://vercel.com/sso-api?url=https%3A%2F%2Fx' } }));
  assert.match(sso.error.message, /Vercel Deployment Protection/);
  const lostCookie = await run((path, init) => (path === '/api/auth/login' ? json(200, {}) : healthy(path, init)));
  assert.match(lostCookie.error.message, /\/api\/status answered 401 after the administrator signed in/);
  assert.doesNotMatch(lostCookie.error.message, /Vercel Deployment Protection/);
});

test("Vercel's bypass-cookie redirect is followed; every request carries the bypass headers; the token is never printed", async () => {
  const { error, requests, printed } = await run((path, init, n) => {
    if (n === 1) return new Response(null, { status: 307, headers: { location: `${BASE}/api/health`, 'set-cookie': '_vercel_jwt=jwt1; Path=/; HttpOnly; Secure' } });
    return healthy(path, init);
  });
  assert.equal(error, null);
  assert.deepEqual(
    requests.map((r) => `${r.method} ${new URL(r.url).pathname}`),
    ['GET /api/health', 'GET /api/health', 'POST /api/auth/login', 'GET /api/status', 'GET /api/settings/policy'],
  );
  for (const r of requests) {
    assert.equal(r.headers['x-vercel-protection-bypass'], TOKEN);
    assert.equal(r.headers['x-vercel-set-bypass-cookie'], 'true');
  }
  for (const r of requests.slice(1)) assert.match(r.headers.cookie, /_vercel_jwt=jwt1/);
  assert.match(requests[3].headers.cookie, /foa_session=abc/);
  assert.deepEqual(printed, [`Rehearsing ${BASE} (demo mode, AI reader off, agent automations off, readings not trusted).`]);
  assert.ok(!printed.join('\n').includes(TOKEN));
});

test('a Production deployment (or demo mode off) is still refused after sign-in', async () => {
  const { error } = await run((path, init) => (path === '/api/status' ? json(200, { demoReset: false }) : healthy(path, init)));
  assert.match(error.message, /does not allow Load demo month/);
});

test('isVercelProtection: only Vercel answers count', () => {
  const html = (status, body) => new Response(body, { status, headers: { 'content-type': 'text/html' } });
  assert.equal(isVercelProtection(json(401, { error: 'Sign in first' }), '{"error":"Sign in first"}'), false);
  assert.equal(isVercelProtection(html(401, 'Unauthorized'), 'Unauthorized'), false);
  assert.equal(isVercelProtection(html(401, ''), '<title>Authentication Required</title>'), true);
  assert.equal(isVercelProtection(new Response(null, { status: 307, headers: { location: '/api/health' } })), false);
});

const policyAnswer = (values) => json(200, { fields: Object.entries(values).map(([key, value]) => ({ key, value })) });
const ALL = (v) => Object.fromEntries(AUTOMATION_KEYS.map((k) => [k, v]));

test("the agent's automations and the confidence floor are read from Settings", async () => {
  const on = await run((path, init) => (path === '/api/settings/policy' ? policyAnswer({ ...ALL(true), confidenceFloor: 85 }) : healthy(path, init)));
  assert.equal(on.error, null);
  assert.equal(on.env.REHEARSAL_AUTOMATION, 'on');
  assert.equal(on.env.REHEARSAL_TRUSTED, 'yes');
  const off = await run((path, init) => (path === '/api/settings/policy' ? policyAnswer({ ...ALL(false), confidenceFloor: 99 }) : healthy(path, init)));
  assert.equal(off.env.REHEARSAL_AUTOMATION, 'off');
  assert.equal(off.env.REHEARSAL_TRUSTED, 'no');
  const mixed = await run((path, init) => (path === '/api/settings/policy' ? policyAnswer({ ...ALL(true), autoRecheck: false }) : healthy(path, init)));
  assert.match(mixed.error.message, /some of the agent's automations are on and some off/);
});
