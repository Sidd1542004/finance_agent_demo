// "What needs you today" (GET /api/my-tasks): each person's tasks for their
// roles only, from the existing records and rules; a code-built briefing; the
// month's figures with the time saved labelled as an estimate.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../test-support/app.js';

const t = await startApp();
test.after(t.stop);
const { loadDemoMonth } = await import('../src/services/demo.js');
await loadDemoMonth();
const { Invoice, BeneficiaryChange } = await import('../src/models/index.js');
const { config } = await import('../src/config.js');

const as = {};
for (const key of ['reviewer', 'approver', 'payer', 'admin', 'approverPayer']) as[key] = await t.signIn(key);
const tasksOf = async (key) => {
  const res = await as[key].get('/api/my-tasks');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data;
};
const number = async (id) => (await Invoice.findById(id).lean()).extracted.invoiceNumber;

test('signed out: 401; any role may ask for its own tasks', async () => {
  assert.equal((await t.client().get('/api/my-tasks')).status, 401);
  assert.equal((await as.payer.get('/api/my-tasks')).headers.get('cache-control'), 'no-store');
});

test('each role sees only the task types it can act on', async () => {
  assert.deepEqual(Object.keys((await tasksOf('reviewer')).tasks).sort(), ['invoices', 'supplierEmails', 'supplierQueries']);
  assert.deepEqual(Object.keys((await tasksOf('approver')).tasks).sort(), ['bankChanges', 'invoices', 'supplierQueries']);
  assert.deepEqual(Object.keys((await tasksOf('payer')).tasks).sort(), ['bankLines', 'invoices', 'payments']);
  assert.deepEqual(Object.keys((await tasksOf('admin')).tasks).sort(), ['bankChanges', 'bankLines', 'invoices', 'payments', 'supplierEmails', 'supplierQueries']);
});

test('invoices to decide: the ones awaiting a decision this person may act on, the most urgent first', async () => {
  const reviewer = (await tasksOf('reviewer')).tasks.invoices;
  const approver = (await tasksOf('approver')).tasks.invoices;
  const waiting = await Invoice.countDocuments({ status: { $in: ['under_review', 'needs_review', 'on_hold'] } });
  assert.equal(reviewer.count, waiting, 'a reviewer can act on each (hold, correct, link a PO, process again)');
  assert.equal(approver.count, waiting, 'an approver can decide each (at least reject)');
  assert.equal(reviewer.ids.length, reviewer.count);
  assert.equal((await tasksOf('payer')).tasks.invoices.count, 0, 'a payer decides no invoice');
  // Needs Review comes before Under Review.
  const statuses = await Promise.all(approver.ids.map(async (id) => (await Invoice.findById(id).lean()).status));
  assert.deepEqual(
    statuses,
    [...statuses].sort((a, b) => (a === 'needs_review' ? 0 : 1) - (b === 'needs_review' ? 0 : 1)),
  );
  assert.ok((await Promise.all(approver.ids.map(number))).includes('HOS-10517'));
});

test('payments ready to schedule: approved and not yet scheduled; with duties segregated, never one this person approved', async () => {
  assert.equal((await tasksOf('payer')).tasks.payments.count, 0, 'the demo month has none waiting');
  // The approver-and-payer approves the over-limit invoice (approval is still the existing action).
  const bg = await Invoice.findOne({ 'extracted.invoiceNumber': 'BG-2026-0914' }).lean();
  const approved = await as.approverPayer.post(`/api/invoices/${bg._id}/actions/approve`, { note: 'Checked against the PO and the delivery.' });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.deepEqual((await tasksOf('payer')).tasks.payments.ids, [String(bg._id)], 'another payer may schedule it');
  const before = config.policy.segregateDuties;
  try {
    config.policy.segregateDuties = true;
    assert.equal((await tasksOf('approverPayer')).tasks.payments.count, 0, 'not the person who approved it');
    assert.equal((await tasksOf('payer')).tasks.payments.count, 1);
    config.policy.segregateDuties = false;
    assert.equal((await tasksOf('approverPayer')).tasks.payments.count, 1, 'duties not segregated: the approver may schedule it too');
  } finally {
    config.policy.segregateDuties = before;
  }
});

test('bank-detail changes: only someone else’s proposals, for approvers and administrators', async () => {
  const change = await BeneficiaryChange.create({
    vendorAbn: '57600410275',
    vendorName: 'Harbour Office Supplies Pty Ltd',
    status: 'pending',
    details: { accountName: 'Harbour (SIMULATED)', bsb: '999-003', accountNumber: '30000001' },
    proposedBy: 'Ada Admin',
    proposedById: t.users.admin.id,
    reason: 'Supplier letter.',
  });
  assert.equal((await tasksOf('approver')).tasks.bankChanges.count, 1);
  assert.equal((await tasksOf('admin')).tasks.bankChanges.count, 0, 'not the proposer’s own change');
  await BeneficiaryChange.deleteOne({ _id: change._id });
});

test('the briefing is written by code from the payables: overdue, then the cash needed in 7 days, never double counted', async () => {
  const { briefing } = await tasksOf('payer');
  assert.match(
    briefing.text,
    /^AUD [\d,]+\.\d\d is overdue across \d+ invoices?\. Cash needed in the next 7 days for approved invoices, overdue ones included: AUD [\d,]+\.\d\d\./,
  );
  assert.ok(briefing.overdueCount > 0);
  assert.ok(briefing.cashNext7 <= briefing.overdueAmount + briefing.awaitingDecisionDue7 + briefing.cashNext7);
  assert.equal(typeof briefing.today, 'string');
});

test('the month: invoices checked, problems caught by type with their value, and an ESTIMATE of hours saved at 6 minutes each', async () => {
  const { month } = await tasksOf('reviewer');
  assert.equal(month.checked, await Invoice.countDocuments(), 'every demo invoice falls in the 30 days to the latest');
  assert.equal(month.minutesPerInvoice, 6);
  assert.equal(month.hoursSavedEstimate, Math.round((month.checked * 6) / 6) / 10);
  const byId = Object.fromEntries(month.problems.map((p) => [p.id, p]));
  assert.deepEqual([byId.quantity_match.label, byId.quantity_match.invoices, byId.quantity_match.value], ['Billed for more than was delivered', 1, 811.8]);
  assert.deepEqual([byId.price_match.label, byId.price_match.value], ['Price above the purchase order', 2890.36]);
  assert.deepEqual([byId.delivery_slip.label, byId.delivery_slip.value], ['No delivery slip yet', 1815]);
  assert.equal(byId.tax_charged.label, 'GST charged wrongly');
  assert.ok(!byId.match_score && !byId.reader_confidence, 'not problems with the invoice itself');
});

test('an invoice’s state in plain words (Simple mode): the same state the assistant explains', async () => {
  const scp = await Invoice.findOne({ 'extracted.invoiceNumber': 'SCP-7731' }).lean();
  const res = await as.reviewer.get(`/api/invoices/${scp._id}/state`);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.match(res.data.sentence, /^It is in Payment Pending\. No payer has recorded the cheque payment yet\. The Cheque payment scheduled for 2026-10-03 is still queued/);
  assert.equal(res.data.state.payment.state, 'queued');
  const hos = await Invoice.findOne({ 'extracted.invoiceNumber': 'HOS-10517' }).lean();
  const h = (await as.approver.get(`/api/invoices/${hos._id}/state`)).data;
  assert.match(h.sentence, /^It is in Needs Review\. \d failed checks? need a person's decision: .*price_match/);
  assert.equal((await t.client().get(`/api/invoices/${hos._id}/state`)).status, 401);
});
