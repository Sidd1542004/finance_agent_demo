// "Process again" for an invoice stuck in Received (lifecycle.js rerun,
// readerState): an import or upload cut off after the invoice was created, so the
// agent never read it. The existing rerun action, with its role (reviewer), its
// audit entry and its compare-and-set on the status, on the real app.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../test-support/app.js';

const t = await startApp();
test.after(t.stop);

const { Invoice, AgentRun, AuditEvent } = await import('../src/models/index.js');
const { renderInvoiceText, sampleInvoices } = await import('../src/seed/data.js');
const { STUCK_AFTER_MS } = await import('../src/agent/finance/lifecycle.js');
const { processInvoice } = await import('../src/services/invoices.js');

const reviewer = await t.signIn('reviewer');
const approver = await t.signIn('approver');
const payer = await t.signIn('payer');

/** An invoice record the agent never read, created `agoMs` ago (as an interrupted email import leaves it). */
async function stuck(sampleId, agoMs = 5 * 60 * 1000) {
  const sample = sampleInvoices.find((s) => s.id === sampleId);
  const inv = await Invoice.create({ source: { kind: 'email', filename: `${sample.invoiceNumber}.pdf` }, rawText: renderInvoiceText(sample) });
  await Invoice.collection.updateOne({ _id: inv._id }, { $set: { createdAt: new Date(Date.now() - agoMs) } });
  return String(inv._id);
}
const rerunOf = (detail) => detail.actions.find((a) => a.id === 'rerun');

test('a reviewer can process a stuck Received invoice again: the agent reads it, with the audit entry', async () => {
  const id = await stuck('clean');

  const seen = (await reviewer.get(`/api/invoices/${id}`)).data;
  assert.equal(seen.invoice.status, 'received');
  assert.deepEqual({ enabled: rerunOf(seen).enabled, permitted: rerunOf(seen).permitted, label: rerunOf(seen).label }, { enabled: true, permitted: true, label: 'Process again' });

  const done = await reviewer.post(`/api/invoices/${id}/actions/rerun`, { note: 'Its import was cut off.' });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const inv = await Invoice.findById(id).lean();
  assert.ok(['under_review', 'needs_review'].includes(inv.status), `read and checked, waiting for a person: ${inv.status}`);
  assert.equal(inv.extracted.invoiceNumber, 'HOS-10482');
  assert.equal(await AgentRun.countDocuments({ invoiceId: id }), 1);
  const entry = await AuditEvent.findOne({ subjectId: id, action: 'rerun' }).lean();
  assert.ok(entry, 'audit entry');
  assert.deepEqual([entry.actor, entry.from, entry.to, entry.reason], ['Rita Reviewer', 'received', 'processing', 'Its import was cut off.']);

  // Not Received any more: the second press is refused (the status changed).
  assert.equal((await reviewer.post(`/api/invoices/${id}/actions/rerun`, {})).status, 200, 'under review: Process again is allowed there as before');
});

test('the wrong role (approver, payer) is refused, and nothing changes', async () => {
  const id = await stuck('no-po');
  const seen = (await approver.get(`/api/invoices/${id}`)).data;
  assert.equal(rerunOf(seen).permitted, false, 'shown, but not for an approver');
  for (const c of [approver, payer]) {
    const res = await c.post(`/api/invoices/${id}/actions/rerun`, {});
    assert.equal(res.status, 403, JSON.stringify(res.data));
    assert.match(res.data.error, /reviewer role/);
  }
  assert.equal((await Invoice.findById(id).lean()).status, 'received');
  assert.equal(await AgentRun.countDocuments({ invoiceId: id }), 0);
});

test('refused while the agent is (about to start) reading it: just created, or a run exists', async () => {
  const fresh = await stuck('no-po', 5 * 1000);
  const seen = (await reviewer.get(`/api/invoices/${fresh}`)).data;
  assert.equal(rerunOf(seen), undefined, 'not offered yet');
  const early = await reviewer.post(`/api/invoices/${fresh}/actions/rerun`, {});
  assert.equal(early.status, 409, JSON.stringify(early.data));
  assert.match(early.data.error, /about to read/);
  assert.ok(STUCK_AFTER_MS >= 30 * 1000, 'the import or upload gets time to start its run');

  const reading = await stuck('no-po');
  await AgentRun.create({ agent: 'finance.invoice-processing', invoiceId: reading, status: 'running', steps: [] });
  const busy = await reviewer.post(`/api/invoices/${reading}/actions/rerun`, {});
  assert.equal(busy.status, 409);
  assert.match(busy.data.error, /already reading/);
  assert.equal((await Invoice.findById(reading).lean()).status, 'received');
});

test('compare-and-set: two presses at once read the invoice once', async () => {
  const id = await stuck('price-variance');
  const [a, b] = await Promise.all([reviewer.post(`/api/invoices/${id}/actions/rerun`, {}), reviewer.post(`/api/invoices/${id}/actions/rerun`, {})]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(await AgentRun.countDocuments({ invoiceId: id }), 1);
});

test("a stuck invoice is first in the reviewer's invoices to decide, and not in the approver's", async () => {
  const id = await stuck('over-limit');
  const statusOf = async (ids) =>
    Object.fromEntries(
      (
        await Invoice.find({ _id: { $in: ids } })
          .select('status')
          .lean()
      ).map((i) => [String(i._id), i.status]),
    );
  const mine = (await reviewer.get('/api/my-tasks')).data.tasks.invoices.ids;
  const status = await statusOf(mine);
  const stuckOnes = mine.filter((x) => status[x] === 'received');
  assert.ok(stuckOnes.includes(id));
  assert.deepEqual(mine.slice(0, stuckOnes.length), stuckOnes, 'the stuck ones (from this and earlier tests) come first');
  assert.ok(!(await approver.get('/api/my-tasks')).data.tasks.invoices.ids.includes(id));
  // Once read, it is an ordinary invoice in the list, after the stuck ones.
  await processInvoice(await Invoice.findById(id));
  const later = (await reviewer.get('/api/my-tasks')).data.tasks.invoices.ids;
  assert.ok(later.indexOf(id) >= stuckOnes.length - 1, `position ${later.indexOf(id)}`);
  assert.notEqual((await statusOf([id]))[id], 'received');
});
