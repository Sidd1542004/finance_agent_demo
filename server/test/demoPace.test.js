// Load demo month with the AI on, under Groq's free-tier limit (a stand-in that counts tokens as Groq
// does) and as on Vercel, where nothing runs between requests: the load answers at once, and the
// invoices Groq refused are read by the requests that follow, with the agent's own steps.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../test-support/app.js';

const LIMIT = 8000; // tokens a minute, the lowest free-tier limit of the models this app is used with
const clock = { t: Date.now() };
const groq = { calls: [], refused: 0, have: LIMIT, at: clock.t };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (!String(url).startsWith('https://api.groq.com/')) return realFetch(url, opts);
  const body = JSON.parse(opts.body);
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
    ...(refused ? { 'retry-after': '20' } : {}),
  };
  if (refused) return new Response('{}', { status: 429, headers });
  const text = /Invoice text:\n"""\n([\s\S]*?)\n"""/.exec(body.messages[1].content)?.[1];
  const value = text ? { ...extractWithRules(text).extracted, documentType: 'invoice', confidence: 1, notes: null } : { body: '' };
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }] }), { status: 200, headers });
};

process.env.VERCEL = '1'; // no background work: only what requests do
const t = await startApp({ GROQ_API_KEY: 'test-groq-key', GROQ_MODEL: 'stand-in-model', AGENT_AUTOMATION: 'on', AI_RETRY_DELAYS_SECONDS: '15,30,60,120,120' });
test.after(async () => {
  delete process.env.VERCEL;
  globalThis.fetch = realFetch;
  await t.stop();
});
const { extractWithRules } = await import('../src/agent/finance/extract.js');
const { loadDemoMonth } = await import('../src/services/demo.js');
const { runDueRereads } = await import('../src/services/reread.js');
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

test('the load does not wait for Groq; the requests after it finish the reading, the emails and the history', async () => {
  const slept = Date.now();
  await loadDemoMonth();
  const seconds = (Date.now() - slept) / 1000;
  assert.ok(seconds < 10, `the load took ${seconds} s`);
  assert.ok(groq.refused > 0, 'the limit did refuse some readings');
  const waiting = await Invoice.countDocuments({ 'reread.status': 'waiting' });
  assert.ok(waiting > 0, 'and those invoices wait');
  assert.equal(await Invoice.countDocuments({ 'reread.status': 'waiting', 'reread.stage': 'act' }), 0, 'no step of the agent was left behind');

  // An open page asks every few seconds: one step each time, inside its own request.
  const started = clock.t;
  while (await Invoice.exists({ 'reread.status': { $in: ['waiting', 'running'] } })) {
    clock.t += 5000;
    await runDueRereads({ max: 1, now: () => new Date(clock.t), pacing });
    assert.ok(clock.t - started < 10 * 60000, 'it finishes');
  }
  const minutes = (clock.t - started) / 60000;
  assert.ok(minutes < 5, `all read ${minutes.toFixed(1)} minutes later`);

  const rows = await Invoice.find().sort({ createdAt: 1 }).lean();
  // The copy of HOS-10482 is rejected as the same document, whoever read it.
  const live = rows.filter((i) => !(i.automation?.done || []).some((d) => d.kind === 'duplicate_rejected'));
  assert.equal(live.length, 9);
  assert.deepEqual(
    live.filter((i) => i.aiFallback || i.extraction.method !== 'groq').map((i) => i.extracted.invoiceNumber),
    [],
    'every invoice was read by the AI',
  );
  const status = Object.fromEntries(live.map((i) => [i.source.sampleId, i.status]));
  assert.deepEqual(status, {
    clean: 'payment_pending',
    'quantity-variance': 'payment_pending',
    'price-variance': 'on_hold',
    'gst-error': 'rejected',
    'over-limit': 'under_review',
    'unknown-supplier': 'rejected',
    'no-po': 'needs_review',
    'no-delivery-slip': 'needs_review',
    'service-no-slip': 'under_review',
  });
  const price = live.find((i) => i.source.sampleId === 'price-variance');
  assert.ok(
    price.automation.done.some((d) => d.kind === 'supplier_emailed'),
    'HOS-10517: the supplier was emailed',
  );
  assert.deepEqual([...new Set((await SupplierDispute.find().lean()).map((d) => d.status))], ['sent'], 'no draft is left unsent');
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
