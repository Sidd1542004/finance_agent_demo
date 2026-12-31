// "Load demo month" when the AI reader refuses some calls (services/demo.js): the load never waits.
// The refused samples are read by the rules reader and counted in the badge; the queue reads them
// again (demoPace.test.js). A stand-in plays the AI reader: the rules reader's answers. No network.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestDatabase, testEnv } from '../test-support/mongo.js';

const db = await startTestDatabase();
testEnv(db.uri);
const { ensureDatabase } = await import('../src/app.js');
await ensureDatabase();
const { loadDemoMonth, LOAD } = await import('../src/services/demo.js');
const { readerFallbackStatus } = await import('../src/services/invoices.js');
const { extractWithRules } = await import('../src/agent/finance/extract.js');
const { GroqError } = await import('../src/llm/groq.js');
const { timeLeftMs } = await import('../src/llm/deadline.js');
const { Invoice } = await import('../src/models/index.js');
test.after(() => db.stop());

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

/** Read with the stand-in, and the rules reader when it refuses (as invoiceAgent.js read does). */
const readWith = (ai) => async (text) => {
  try {
    return { reading: await ai.extract(text), fellBack: null };
  } catch (err) {
    const fellBack = { code: err.code, reason: err.message, at: new Date().toISOString() };
    return { reading: extractWithRules(text, { fallback: fellBack }), fellBack };
  }
};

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

test('a refused reading is not waited for: that sample is flagged, the others are as usual', async () => {
  const started = Date.now();
  const ai = standIn([9]);
  const result = await loadDemoMonth(null, { read: readWith(ai) });
  assert.equal(ai.calls, 9, 'one reading a sample; the copy is the same document');
  assert.ok(Date.now() - started < 10000);
  assert.deepEqual(result.invoices, { payment_pending: 2, needs_review: 7, rejected: 1 });
  const invoices = await Invoice.find().sort({ _id: 1 }).select('source.sampleId status aiFallback').lean();
  assert.deepEqual(
    invoices.map((i) => [i.source.sampleId, i.status]),
    EXPECTED,
  );
  assert.deepEqual(
    invoices.filter((i) => i.aiFallback).map((i) => [i.source.sampleId, i.aiFallback.code]),
    [['service-no-slip', 'rate_limit']],
  );
  assert.equal((await readerFallbackStatus()).invoicesWaiting, 1);
});

test('every reading in the load has a short time limit', async () => {
  const left = [];
  await loadDemoMonth(null, {
    read: async (text) => {
      left.push(timeLeftMs());
      return { reading: extractWithRules(text), fellBack: null };
    },
  });
  assert.equal(left.length, 9);
  assert.ok(Math.max(...left) <= LOAD.readMs && LOAD.totalMs <= 20000);
});

test('without a key the loader reads with the rules reader as before, and the badge has nothing to count', async () => {
  const result = await loadDemoMonth();
  assert.deepEqual(result.invoices, { payment_pending: 2, needs_review: 7, rejected: 1 });
  assert.equal(await Invoice.countDocuments({ aiFallback: { $ne: null } }), 0);
});
