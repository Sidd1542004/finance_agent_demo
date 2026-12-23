// The bypass token goes only to the site being rehearsed: page requests through a
// route, API requests through context.request; other origins never see it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bypassFor } from '../lib/bypass.js';

const ORIGIN = 'https://finance-agent-git-feature-x-team.vercel.app';
const TOKEN = 'bypass-secret-0123456789abcdef';

/** A stand-in browser context: records the route handler and what context.request sent. */
function fakeContext() {
  const sent = [];
  const record =
    (method) =>
    async (url, options = {}) =>
      sent.push({ method, url, headers: options.headers || {} });
  return {
    handler: null,
    sent,
    route: async function (pattern, handler) {
      this.handler = handler;
    },
    request: { get: record('get'), post: record('post'), put: record('put'), patch: record('patch'), delete: record('delete'), head: record('head'), fetch: record('fetch') },
  };
}

/** Run the route handler for one page request; returns the headers it was continued with (undefined: unchanged). */
function through(context, url) {
  let overrides;
  context.handler({ request: () => ({ url: () => url, headers: () => ({ accept: '*/*' }) }), fallback: (o) => (overrides = o) });
  return overrides?.headers;
}

const withToken = async (fn, token = TOKEN) => {
  const saved = process.env.VERCEL_BYPASS_TOKEN;
  if (token) process.env.VERCEL_BYPASS_TOKEN = token;
  else delete process.env.VERCEL_BYPASS_TOKEN;
  try {
    await fn();
  } finally {
    if (saved === undefined) delete process.env.VERCEL_BYPASS_TOKEN;
    else process.env.VERCEL_BYPASS_TOKEN = saved;
  }
};

test("page requests: the Preview's own origin gets the bypass headers; Google Fonts and other sites do not", () =>
  withToken(async () => {
    const context = fakeContext();
    assert.equal(await bypassFor(context, ORIGIN), true);
    const own = through(context, `${ORIGIN}/assets/index.js`);
    assert.equal(own['x-vercel-protection-bypass'], TOKEN);
    assert.equal(own['x-vercel-set-bypass-cookie'], 'true');
    assert.equal(own.accept, '*/*', 'the request keeps its own headers');
    for (const other of [
      'https://fonts.googleapis.com/css2?family=Inter',
      'https://fonts.gstatic.com/s/inter.woff2',
      'https://finance-agent.vercel.app/api/health',
      'http://finance-agent-git-feature-x-team.vercel.app/',
    ])
      assert.equal(through(context, other), undefined, other);
  }));

test('API requests: relative URLs and the same origin get the headers; another origin does not', () =>
  withToken(async () => {
    const context = fakeContext();
    await bypassFor(context, ORIGIN);
    await context.request.post('/api/auth/login', { data: {}, headers: { 'x-foa-request': '1' } });
    await context.request.get(`${ORIGIN}/api/status`);
    await context.request.get('https://example.com/elsewhere');
    const [login, status, elsewhere] = context.sent;
    assert.equal(login.headers['x-vercel-protection-bypass'], TOKEN);
    assert.equal(login.headers['x-foa-request'], '1', "the call's own headers are kept");
    assert.equal(status.headers['x-vercel-protection-bypass'], TOKEN);
    assert.equal(elsewhere.headers['x-vercel-protection-bypass'], undefined);
  }));

test('no token: no route and no change to requests (local runs)', () =>
  withToken(async () => {
    const context = fakeContext();
    assert.equal(await bypassFor(context, ORIGIN), false);
    assert.equal(context.handler, null);
    await context.request.get('/api/health');
    assert.deepEqual(context.sent[0].headers, {});
  }, null));
