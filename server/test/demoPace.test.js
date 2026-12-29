// Load demo month within Groq's free-tier limits (llm/pace.js): a stand-in Groq that counts
// tokens as Groq does, and refuses what does not fit, refuses nothing; so every invoice is
// read by the AI and the agent's automations run during the load. The clock is virtual.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../test-support/app.js';

const LIMIT = 8000; // tokens a minute, the lowest free-tier limit of the models this app is used with
const clock = { t: Date.parse('2026-12-01T00:00:00Z') };
const groq = { calls: [], refused: 0, have: LIMIT, at: clock.t };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (!String(url).startsWith('https://api.groq.com/')) return realFetch(url, opts);
  const body = JSON.parse(opts.body);
  clock.t += 1500; // the model takes a moment
  groq.have = Math.min(LIMIT, groq.have + ((clock.t - groq.at) * LIMIT) / 60000);
  groq.at = clock.t;
  const tokens = Math.ceil(JSON.stringify(body.messages).length / 4) + 700;
  const refused = groq.have < tokens;
  if (refused) groq.refused += 1;
  else groq.have -= tokens;
  groq.calls.push(clock.t);
  const headers = {
    'content-type': 'application/json',
    'x-ratelimit-limit-tokens': String(LIMIT),
    'x-ratelimit-remaining-tokens': String(Math.floor(groq.have)),
    ...(refused ? { 'retry-after': '0' } : {}),
  };
  if (refused) return new Response('{}', { status: 429, headers });
  const text = /Invoice text:\n"""\n([\s\S]*?)\n"""/.exec(body.messages[1].content)?.[1];
  const value = text ? { ...extractWithRules(text).extracted, documentType: 'invoice', confidence: 1, notes: null } : { body: '' };
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }] }), { status: 200, headers });
};

const t = await startApp({ GROQ_API_KEY: 'test-groq-key', GROQ_MODEL: 'stand-in-model', AGENT_AUTOMATION: 'on' });
test.after(async () => {
  globalThis.fetch = realFetch;
  await t.stop();
});
const { extractWithRules } = await import('../src/agent/finance/extract.js');
const { loadDemoMonth } = await import('../src/services/demo.js');
const { withPacing, waitForRoomMs, noteLimits, resetPace } = await import('../src/llm/pace.js');
const { withDeadline } = await import('../src/llm/deadline.js');
const { groqJson } = await import('../src/llm/groq.js');
const { Invoice, SupplierDispute } = await import('../src/models/index.js');

const pacing = {
  now: () => clock.t,
  sleep: async (ms) => {
    clock.t += ms;
  },
};

test('nothing is refused, every invoice is read by the AI, and the automations run during the load', async () => {
  const started = clock.t;
  await loadDemoMonth(null, { pacing });
  assert.equal(groq.refused, 0);
  const rows = await Invoice.find().sort({ createdAt: 1 }).lean();
  assert.deepEqual(
    rows.filter((i) => i.aiFallback || i.reread || i.extraction.method !== 'groq').map((i) => i.extracted.invoiceNumber),
    [],
  );
  const price = rows.find((i) => i.extracted.invoiceNumber === 'HOS-10517');
  assert.equal(price.status, 'on_hold');
  assert.deepEqual(
    price.automation.done.map((d) => d.kind),
    ['supplier_emailed'],
  );
  const disputes = await SupplierDispute.find().lean();
  assert.equal(disputes.length, 3);
  assert.ok(disputes.every((d) => d.status === 'sent' && d.draft.fallbackReason !== 'rate_limit'));
  const seconds = (clock.t - started) / 1000;
  assert.ok(seconds < 240, `the load takes ${Math.round(seconds)} s, inside the request's 270 s`);
  const gaps = groq.calls.slice(1).map((at, i) => at - groq.calls[i]);
  assert.ok(Math.min(...gaps) >= 2000, 'under 30 requests a minute');
});

test('the wait comes from what Groq reports; no figures, no wait beyond the gap', () => {
  resetPace();
  assert.equal(waitForRoomMs('m', 3000, 0), 0);
  noteLimits('m', new Headers({ 'x-ratelimit-limit-tokens': '6000', 'x-ratelimit-remaining-tokens': '1000' }));
  const now = Date.now();
  const wait = waitForRoomMs('m', 3000, now);
  assert.ok(wait > 19000 && wait <= 20000, `2,000 tokens at 6,000 a minute: ${wait}`);
  assert.ok(waitForRoomMs('m', 50000, now) <= 50000, 'a call bigger than the limit waits for a full allowance, not for ever');
  assert.equal(waitForRoomMs('m', 3000, now + 60000), 0);
});

test('only paced work waits, and never past its request’s deadline', async () => {
  const slept = [];
  const fetchImpl = async () => new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 });
  const call = () => groqJson({ apiKey: 'k', model: 'full', system: 's', user: 'u', fetchImpl });
  const full = () => noteLimits('full', new Headers({ 'x-ratelimit-limit-tokens': '1000', 'x-ratelimit-remaining-tokens': '0' }));
  const options = { sleep: async (ms) => void slept.push(ms), gapMs: 0 };
  resetPace();
  full();
  await call();
  assert.deepEqual(slept, [], 'a person’s upload or question does not wait');
  await withPacing(call, options);
  assert.equal(slept.length, 1);
  await withDeadline(Date.now() + 40000, () => withPacing(call, options));
  assert.equal(slept.length, 1, 'too little time left: it tries at once');
});
