// "Load demo month" with the AI reader (services/demo.js patientReader): Groq's
// per-minute limits refuse some calls while the loader reads ten invoices in a
// row. The loader waits as long as Groq asks and tries again, so no demo invoice
// is left "AI reader unavailable" (the badge is 0) and every one ends in its
// usual state. A stand-in plays the AI reader here: the rules reader's answers,
// with some calls refused with 429 first. No network, no real waiting.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestDatabase, testEnv } from '../test-support/mongo.js';

const db = await startTestDatabase();
testEnv(db.uri);
const { ensureDatabase } = await import('../src/app.js');
await ensureDatabase();
const { loadDemoMonth, patientReader, PATIENCE } = await import('../src/services/demo.js');
const { readerFallback, readerFallbackStatus } = await import('../src/services/invoices.js');
const { extractWithRules } = await import('../src/agent/finance/extract.js');
const { GroqError } = await import('../src/llm/groq.js');
const { withDeadline } = await import('../src/llm/deadline.js');
const { Invoice } = await import('../src/models/index.js');
test.after(() => db.stop());

const quiet = { warn() {}, error() {} };
const limited = (retryAfterMs = 7000) => new GroqError('rate_limit', 'Groq rate limit reached. Wait a moment and process the invoice again.', { retryAfterMs });

/** The stand-in AI reader: refuses the calls listed in `refuse` (by call number) with 429. */
function standIn(refuse) {
  const s = { calls: 0, refused: 0 };
  s.extract = async (text) => {
    s.calls += 1;
    if (refuse.includes(s.calls)) {
      s.refused += 1;
      throw limited();
    }
    return extractWithRules(text);
  };
  return s;
}

/** A clock that only moves when the loader sleeps. */
function fakeClock() {
  const c = { t: Date.parse('2026-11-28T00:00:00Z'), slept: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => {
    c.slept.push(ms);
    c.t += ms;
  };
  return c;
}

// What the demo month always produces (demoTimeline.test.js), by sample.
const EXPECTED = [
  ['clean', 'payment_pending'],
  ['quantity-variance', 'payment_pending'],
  ['price-variance', 'needs_review'],
  ['gst-error', 'rejected'],
  ['over-limit', 'needs_review'],
  ['unknown-supplier', 'needs_review'],
  ['no-po', 'needs_review'],
  ['no-delivery-slip', 'needs_review'],
  ['service-no-slip', 'needs_review'],
  ['clean', 'needs_review'],
];

test('Load demo month with a rate-limited AI reader: badge 0, every demo invoice in its expected state', async () => {
  // Calls 2 and 5 refused once; the 9th invoice (call 11 after two retries) refused twice in a row, as on 18 Nov.
  const ai = standIn([2, 5, 11, 12]);
  const clock = fakeClock();
  const result = await loadDemoMonth(null, { reader: { extract: patientReader(ai.extract, { sleep: clock.sleep, now: clock.now }), fallback: readerFallback(quiet) } });

  assert.equal(ai.refused, 4, 'the stand-in did refuse calls');
  assert.equal(ai.calls, 10 + 4, 'each refused call was tried again');
  assert.equal(clock.slept.filter((ms) => ms === 7000).length, 4, 'each rate limit waited as long as Groq asked (Retry-After 7 s)');

  assert.deepEqual(result.invoices, { payment_pending: 2, needs_review: 7, rejected: 1 });
  const invoices = await Invoice.find().sort({ _id: 1 }).select('source.sampleId status aiFallback checks').lean();
  assert.deepEqual(
    invoices.map((i) => [i.source.sampleId, i.status]),
    EXPECTED,
  );
  assert.deepEqual(
    invoices.filter((i) => i.aiFallback || (i.checks || []).some((c) => c.id === 'ai_reader_unavailable')).map((i) => i.source.sampleId),
    [],
    'no invoice was read by the rules reader as a fallback',
  );
  assert.equal((await readerFallbackStatus()).invoicesWaiting, 0, 'the "AI reader unavailable" badge is 0');
});

test('the loader spaces its calls, and stops waiting when the request has no time left (then the usual fallback applies)', async () => {
  // Spacing: two calls in a row are at least gapMs apart.
  const clock = fakeClock();
  const ok = patientReader(async () => 'read', { sleep: clock.sleep, now: clock.now });
  await ok('a');
  await ok('b');
  assert.deepEqual(clock.slept, [PATIENCE.gapMs]);

  // Always refused: waits until the next wait would cut into the reserve, then gives the 429 back.
  const late = fakeClock();
  let calls = 0;
  const never = patientReader(
    async () => {
      calls += 1;
      throw limited(10_000);
    },
    { sleep: late.sleep, now: late.now },
  );
  await assert.rejects(
    withDeadline(late.t + 35_000, () => never('x')),
    (err) => err.code === 'rate_limit',
  );
  assert.equal(calls, 2, 'one 10 s wait fits (35 s left, 20 s reserve), a second would not');

  // Other errors are not waited on: the usual fallback handles them at once.
  const other = patientReader(
    async () => {
      throw new GroqError('auth', 'Groq rejected the API key.');
    },
    { sleep: fakeClock().sleep },
  );
  await assert.rejects(other('x'), (err) => err.code === 'auth');
});

test('control: the same refusal without the waiting leaves the 9th invoice "AI reader unavailable" (what happened on 18 Nov)', async () => {
  const ai = standIn([9]);
  await loadDemoMonth(null, { reader: { extract: ai.extract, fallback: readerFallback(quiet) } });
  const flagged = await Invoice.find({ aiFallback: { $ne: null } })
    .select('source.sampleId aiFallback.code')
    .lean();
  assert.deepEqual(
    flagged.map((i) => [i.source.sampleId, i.aiFallback.code]),
    [['service-no-slip', 'rate_limit']],
  );
  assert.equal((await readerFallbackStatus()).invoicesWaiting, 1);
});

test('without a key the loader reads with the rules reader as before, and the badge has nothing to count', async () => {
  const result = await loadDemoMonth();
  assert.deepEqual(result.invoices, { payment_pending: 2, needs_review: 7, rejected: 1 });
  assert.equal(await Invoice.countDocuments({ aiFallback: { $ne: null } }), 0);
});
