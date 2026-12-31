// An invoice read while the AI reader is busy (429) is read again by it shortly after
// (services/reread.js), and then the checks and the agent's automations run as usual.
// Through the real app, with Groq replaced by a stand-in that can be made busy.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../test-support/app.js';

const realFetch = globalThis.fetch;
const groq = { busy: false, status: 429, calls: 0 };
globalThis.fetch = async (url, opts) => {
  if (!String(url).startsWith('https://api.groq.com/')) return realFetch(url, opts);
  groq.calls += 1;
  const json = { 'content-type': 'application/json', 'retry-after': '0' };
  if (groq.busy) return new Response(JSON.stringify({ error: { message: 'stand-in' } }), { status: groq.status, headers: json });
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer(JSON.parse(opts.body))) } }] }), { status: 200, headers: json });
};

const t = await startApp({ GROQ_API_KEY: 'test-groq-key', GROQ_MODEL: 'stand-in-model', AGENT_AUTOMATION: 'on', CRON_SECRET: 'a-test-cron-secret-of-at-least-32-characters' });
test.after(async () => {
  globalThis.fetch = realFetch;
  await t.stop();
});
const { extractWithRules } = await import('../src/agent/finance/extract.js');
const { runDueRereads } = await import('../src/services/reread.js');
const { config } = await import('../src/config.js');
const { Invoice, AuditEvent, SupplierDispute, OutboxMessage } = await import('../src/models/index.js');
const { GroqError } = await import('../src/llm/groq.js');

/** The stand-in's answer to a reading: what the invoice says, read with high confidence. */
function answer(body) {
  const text = /Invoice text:\n"""\n([\s\S]*?)\n"""/.exec(body.messages[1].content)?.[1];
  return text ? { ...extractWithRules(text).extracted, documentType: 'invoice', confidence: 1, notes: null } : { body: '' };
}

const reviewer = await t.signIn('reviewer');
const admin = await t.signIn('admin');
const none = { read: 0, acted: 0, waiting: 0, gave_up: 0, cancelled: 0 };
const pacing = { sleep: async () => {}, gapMs: 0 };
const later = (minutes) => () => new Date(Date.now() + minutes * 60000);
const run = (minutes, more = {}) => runDueRereads({ now: later(minutes), pacing, ...more });
const get = (id) => Invoice.findById(id).lean();
const kinds = (inv) => (inv.automation?.done || []).map((d) => d.kind);
const failing = (inv) => inv.checks.filter((c) => c.status === 'fail').map((c) => c.id);
async function addWhileBusy(sampleId) {
  groq.busy = true;
  const res = await reviewer.post('/api/invoices', { sampleId });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data.invoice;
}
test.beforeEach(async () => {
  Object.assign(groq, { busy: false, status: 429 });
  await Promise.all([Invoice.deleteMany({}), SupplierDispute.deleteMany({}), OutboxMessage.deleteMany({})]);
});

test('busy: it waits in the queue; once the AI reads it, the checks run again and the supplier is emailed', async () => {
  const added = await addWhileBusy('price-variance');
  assert.equal(added.status, 'needs_review');
  assert.ok(failing(added).includes('ai_reader_unavailable'));
  let inv = await get(added._id);
  assert.equal(inv.reread.status, 'waiting');
  assert.deepEqual([inv.reread.attempts, inv.reread.maxAttempts, inv.reread.code], [0, 5, 'rate_limit']);
  assert.deepEqual(kinds(inv), [], 'nothing done on a reading it cannot trust');
  const task = (await reviewer.get('/api/my-tasks')).data;
  assert.match(JSON.stringify(task), /Waiting to re-read with the AI/);

  // Not due yet: Groq is not called.
  const before = groq.calls;
  assert.deepEqual(await run(0), { ...none });
  assert.equal(groq.calls, before);

  // Still busy: nothing on the invoice changes, it waits longer.
  assert.equal((await run(16)).waiting, 1);
  const still = await get(added._id);
  assert.deepEqual([still.status, still.reread.status, still.reread.attempts], ['needs_review', 'waiting', 1]);
  assert.ok(still.reread.nextAt > inv.reread.nextAt);

  groq.busy = false;
  assert.equal((await run(60)).read, 1);
  inv = await get(added._id);
  assert.equal(inv.status, 'on_hold');
  assert.deepEqual([inv.extraction.method, inv.aiFallback, inv.reread.status], ['groq', null, 'done']);
  assert.deepEqual(kinds(inv), ['reread', 'supplier_emailed'], 'in the order it happened');
  assert.match(inv.automation.done[0].text, /^Read it again with the AI once it was free \(attempt 2 of 5\)/);
  assert.equal((await SupplierDispute.findOne({ invoiceId: inv._id }).lean()).status, 'sent');
  assert.equal(await OutboxMessage.countDocuments({ kind: 'supplier_dispute' }), 1);
  assert.ok(await AuditEvent.exists({ subjectId: String(inv._id), action: 'auto_reread', actor: 'Agent' }));
  assert.equal(inv.approval, null, 'the agent never approves');
  assert.deepEqual(await run(600), { ...none }, 'only once');
});

test('the other automations run after the re-read too: unmatched rejected, a clean invoice ready to approve', async () => {
  const unmatched = await addWhileBusy('unknown-supplier');
  const clean = await addWhileBusy('clean');
  groq.busy = false;
  assert.equal((await run(16)).read, 2);
  const u = await get(unmatched._id);
  assert.equal(u.status, 'rejected');
  assert.deepEqual(kinds(u).slice(0, 2), ['reread', 'unmatched_rejected']);
  assert.equal((await get(clean._id)).status, 'under_review');
});

test('a delivery slip re-check that hits a busy AI is finished by the queue', async () => {
  groq.busy = false;
  const res = await reviewer.post('/api/invoices', { sampleId: 'clean' });
  assert.equal(res.data.invoice.status, 'under_review');
  groq.busy = true;
  const again = await reviewer.post(`/api/invoices/${res.data.invoice._id}/rerun`, {});
  assert.equal(again.data.invoice.status, 'needs_review');
  groq.busy = false;
  assert.equal((await run(16)).read, 1);
  assert.equal((await get(res.data.invoice._id)).status, 'under_review');
});

test('it stays unavailable: after the attempts it is left for a person, with the reason', async () => {
  const added = await addWhileBusy('price-variance');
  const waits = [];
  let minutes = 0;
  const read = async () => {
    throw new GroqError('rate_limit', 'Groq rate limit reached.', { retryAfterMs: 1000 });
  };
  for (let i = 1; i <= 5; i += 1) {
    minutes += 20;
    const at = later(minutes);
    const out = await runDueRereads({ read, now: at, pacing });
    assert.equal(i < 5 ? out.waiting : out.gave_up, 1, `attempt ${i}`);
    if (i < 5) waits.push(Math.round(((await get(added._id)).reread.nextAt - at()) / 60000));
  }
  assert.deepEqual(waits, [15, 15, 15, 15], 'the configured waits');
  const inv = await get(added._id);
  assert.deepEqual([inv.status, inv.reread.status, inv.reread.attempts], ['needs_review', 'gave_up', 5]);
  assert.ok(failing(inv).includes('ai_reader_unavailable'), 'approval stays blocked');
  assert.deepEqual(kinds(inv), ['reread_gave_up']);
  assert.match(inv.automation.done[0].text, /Tried 5 more times .* stayed unavailable \(Groq rate limit reached\.\)\. A person checks it/);
  assert.equal(await SupplierDispute.countDocuments(), 0);
  assert.equal((await run(9999)).read, 0);
  // Processing it again later gives it a new chance.
  groq.busy = true;
  await reviewer.post(`/api/invoices/${added._id}/rerun`, {});
  const queued = (await get(added._id)).reread;
  assert.deepEqual([queued.status, queued.attempts], ['waiting', 0]);
});

test('never sooner than Groq asks; a rejected key is not retried', async () => {
  const added = await addWhileBusy('clean');
  const saved = config.aiRetryDelaysSeconds;
  config.aiRetryDelaysSeconds = [1, 1, 1];
  try {
    const at = new Date(Date.now() + 16 * 60000);
    const read = async () => {
      throw new GroqError('rate_limit', 'busy', { retryAfterMs: 90000 });
    };
    await runDueRereads({ read, now: () => at, pacing });
    assert.equal((await get(added._id)).reread.nextAt - at, 90000);
  } finally {
    config.aiRetryDelaysSeconds = saved;
  }
  groq.status = 401;
  const other = await addWhileBusy('gst-error');
  assert.equal((await get(other._id)).reread, null, 'the key needs a person');
});

test('a person who takes the invoice over is not overruled', async () => {
  const held = await addWhileBusy('price-variance');
  assert.equal((await reviewer.post(`/api/invoices/${held._id}/actions/hold`, { note: 'I am calling them.' })).status, 200);
  const corrected = await addWhileBusy('clean');
  assert.equal(
    (await reviewer.post(`/api/invoices/${corrected._id}/actions/edit_fields`, { note: 'Checked against the original.', fields: { dueDate: '2026-10-21' } })).status,
    200,
  );
  assert.equal((await get(corrected._id)).reread.status, 'cancelled');
  groq.busy = false;
  const calls = groq.calls;
  assert.deepEqual(await run(60), { ...none, cancelled: 1 });
  assert.equal(groq.calls, calls, 'and Groq is not asked');
  assert.equal((await get(held._id)).hold.note, 'I am calling them.');

  // Processed again by a person while the queue was reading it: theirs stands, once.
  const both = await addWhileBusy('gst-error');
  groq.busy = false;
  const read = async (text) => {
    await reviewer.post(`/api/invoices/${both._id}/rerun`, {});
    return extractWithRules(text);
  };
  assert.equal((await run(60, { read })).cancelled, 1);
  const inv = await get(both._id);
  assert.equal(inv.reread.status, 'done');
  assert.ok(!kinds(inv).includes('reread'));
});

test('two servers read it once; one that stops half way is taken over by the next', async () => {
  const added = await addWhileBusy('clean');
  groq.busy = false;
  const calls = groq.calls;
  const outs = await Promise.all([run(16), run(16)]);
  assert.equal(outs[0].read + outs[1].read, 1);
  assert.equal(groq.calls, calls + 1);

  // Stopped after the AI had read it, with the invoice left Processing.
  await Invoice.updateOne(
    { _id: added._id },
    {
      $set: {
        status: 'processing',
        reread: { status: 'running', attempts: 1, maxAttempts: 5, since: new Date().toISOString(), nextAt: new Date(), leaseUntil: new Date(Date.now() + 60000), reading: true },
      },
    },
  );
  assert.equal((await run(0)).read, 0, 'its lease still holds');
  assert.equal((await run(5)).read, 1);
  assert.equal((await get(added._id)).status, 'under_review');
});

test('a draft the agent did not get to send is sent by the next run, not left as a template', async () => {
  const { supplierDisputes } = await import('../src/services/paymentSystem.js');
  const { AGENT } = await import('../src/services/automation.js');
  const added = await addWhileBusy('price-variance');
  await supplierDisputes.draftDispute(added._id, AGENT, { problems: ['price'] });
  groq.busy = false;
  await run(16);
  const disputes = await SupplierDispute.find().lean();
  assert.deepEqual(
    disputes.map((d) => d.status),
    ['sent'],
  );
});

test('it starts by itself in the background after the upload has answered', async () => {
  const saved = config.aiRetryDelaysSeconds;
  config.aiRetryDelaysSeconds = [0.5, 0.5, 0.5];
  try {
    const added = await addWhileBusy('clean');
    assert.equal(added.status, 'needs_review', 'the answer did not wait for it');
    groq.busy = false;
    const until = Date.now() + 20000;
    while ((await get(added._id)).status !== 'under_review' && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    assert.equal((await get(added._id)).status, 'under_review');
  } finally {
    config.aiRetryDelaysSeconds = saved;
  }
  assert.equal((await admin.get('/api/invoices/summary')).data.readerFallback.invoicesWaiting, 0);
});

test('the email could not be sent: the agent tries again, and one email goes out', async () => {
  const { emailDelivery } = await import('../src/services/paymentSystem.js');
  const real = emailDelivery.deliver;
  let failures = 2;
  emailDelivery.deliver = async (m) => {
    if (failures-- > 0) throw new Error('Resend returned an error (429)');
    return real(m);
  };
  try {
    const { invoice } = (await reviewer.post('/api/invoices', { sampleId: 'price-variance' })).data;
    let inv = await get(invoice._id);
    assert.deepEqual([inv.reread.status, inv.reread.stage, inv.reread.code], ['waiting', 'act', 'act_failed']);
    assert.match(inv.reread.reason, /could not be sent/);
    assert.equal((await SupplierDispute.findOne().lean()).status, 'draft');
    assert.doesNotMatch(JSON.stringify((await reviewer.get('/api/my-tasks')).data), /Waiting to re-read/, 'it was read');
    assert.equal((await run(16)).waiting, 1);
    assert.equal((await run(60)).acted, 1);
    inv = await get(invoice._id);
    assert.deepEqual([inv.status, inv.reread.status, kinds(inv)], ['on_hold', 'done', ['supplier_emailed']]);
    assert.deepEqual(
      (await SupplierDispute.find().lean()).map((d) => d.status),
      ['sent'],
    );
    assert.equal(await OutboxMessage.countDocuments({ kind: 'supplier_dispute' }), 1);
  } finally {
    emailDelivery.deliver = real;
  }
});

test('stopped after the draft, or after the email: the next request finishes it, with one email', async () => {
  const cut = async (id, more = {}) =>
    Invoice.updateOne(
      { _id: id },
      {
        $set: {
          reread: { status: 'waiting', stage: 'act', attempts: 0, maxAttempts: 5, since: new Date().toISOString(), nextAt: new Date(), code: 'interrupted', reason: 'x' },
          ...more,
        },
      },
    );
  const { invoice } = (await reviewer.post('/api/invoices', { sampleId: 'price-variance' })).data;
  assert.equal((await get(invoice._id)).reread, null, 'nothing is left waiting when all went well');
  // As if the function had ended between the draft and the send.
  await SupplierDispute.updateOne({}, { $set: { status: 'draft', sentAt: null } });
  await OutboxMessage.deleteMany({});
  await cut(invoice._id, { automation: null });
  assert.equal((await run(1)).acted, 1);
  assert.deepEqual(kinds(await get(invoice._id)), ['supplier_emailed']);
  assert.equal((await SupplierDispute.findOne().lean()).status, 'sent');
  // And between the send and the record of it.
  await cut(invoice._id, { automation: null });
  assert.equal((await run(1)).acted, 1);
  assert.deepEqual(kinds(await get(invoice._id)), ['supplier_emailed']);
  assert.equal(await OutboxMessage.countDocuments({ kind: 'supplier_dispute' }), 1);
  assert.equal(await SupplierDispute.countDocuments(), 1);
  // Stopped after the AI had read and checked it, before the record said so.
  await SupplierDispute.deleteMany({});
  await cut(invoice._id, { automation: null });
  await Invoice.updateOne({ _id: invoice._id }, { $set: { 'reread.reading': true }, $unset: { 'reread.stage': '' } });
  assert.equal((await run(1)).acted, 1);
});

test('as on Vercel, with nothing between requests: an open page and the scheduled tick each do the work', async () => {
  const saved = config.aiRetryDelaysSeconds;
  config.aiRetryDelaysSeconds = [0.05, 0.05, 0.05];
  process.env.VERCEL = '1';
  try {
    const added = await addWhileBusy('price-variance');
    groq.busy = false;
    await new Promise((r) => setTimeout(r, 1500));
    await reviewer.get('/api/my-tasks');
    assert.equal((await get(added._id)).reread.status, 'waiting', 'nothing ran in the background');
    assert.equal((await t.client().post('/api/agent/queue', {})).status, 401);
    const payer = await t.signIn('payer');
    const res = await payer.post('/api/agent/queue', {});
    assert.deepEqual([res.status, res.data.waiting, res.data.nextInMs, res.data.did.read], [200, 0, null, 1]);
    assert.deepEqual(kinds(await get(added._id)), ['reread', 'supplier_emailed']);

    const second = await addWhileBusy('unknown-supplier');
    groq.busy = false;
    await new Promise((r) => setTimeout(r, 100));
    const tick = await fetch(`${t.base}/api/cron/tick`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });
    const body = await tick.json();
    assert.deepEqual([tick.status, body.queue?.did?.read], [200, 1], JSON.stringify(body));
    assert.equal((await get(second._id)).status, 'rejected');
  } finally {
    delete process.env.VERCEL;
    config.aiRetryDelaysSeconds = saved;
  }
});
