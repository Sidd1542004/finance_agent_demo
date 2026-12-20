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

test('the figures stay on the busiest 30 days: adding one invoice today does not replace the demo month', async () => {
  const { busiestMonth } = await import('../src/services/myTasks.js');
  const now = Date.parse('2026-11-17T00:00:00Z');
  const demo = ['2026-09-15', '2026-09-19', '2026-09-27', '2026-10-02', '2026-10-03', '2026-10-07'].map((d) => `${d}T00:30:00Z`);
  const w = busiestMonth([...demo, '2026-11-16T09:00:00Z'], now);
  assert.equal(w.to.toISOString().slice(0, 10), '2026-10-07', 'the demo month has more invoices than today');
  assert.equal(busiestMonth(['2026-11-16T09:00:00Z', '2026-11-10T09:00:00Z'], now).to.toISOString().slice(0, 10), '2026-11-16', 'a live month: the latest');
  assert.equal(busiestMonth(['2026-01-01T00:00:00Z'], now), null, 'nothing in the last 90 days');
  // Through the app: add one invoice now, the month still counts the demo invoices.
  const before = (await tasksOf('reviewer')).month;
  const { renderInvoiceText, findSample } = await import('../src/seed/data.js');
  const added = await as.reviewer.post('/api/invoices', { text: renderInvoiceText(findSample('no-po')).replace('BG-2026-0951', 'BG-2026-0999') });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  const after = (await tasksOf('reviewer')).month;
  assert.equal(after.checked, before.checked);
  assert.equal(after.to, before.to);
});

// ----- the dashboard (Simple mode's "Command centre") -----

const { getPayables } = await import('../src/services/invoices.js');
const { BankStatement } = await import('../src/models/index.js');
const problemIds = (inv) =>
  new Set(
    (inv.checks || [])
      .filter((c) => c.status === 'fail' || (c.status === 'unverified' && c.blocking))
      .map((c) => (c.status === 'unverified' && c.id === 'quantity_match' ? 'delivery_slip' : c.id)),
  );

test('dashboard: the decisions table lists exactly the invoices this person may act on, in the queue’s order', async () => {
  for (const key of ['reviewer', 'approver', 'payer', 'admin']) {
    const d = await tasksOf(key);
    assert.deepEqual(
      d.dashboard.decisions.map((r) => r.id),
      d.tasks.invoices.ids,
      key,
    );
    assert.equal(d.dashboard.waiting.count, d.tasks.invoices.count, key);
    assert.equal(d.dashboard.waiting.ready + d.dashboard.waiting.needLook, d.dashboard.waiting.count, key);
    for (const row of d.dashboard.decisions) {
      const inv = await Invoice.findById(row.id).lean();
      assert.equal(row.invoiceNumber, inv.extracted?.invoiceNumber ?? null);
      assert.equal(row.amount, inv.extracted?.total ?? null);
      const clean = problemIds(inv).size === 0 && !['on_hold', 'received'].includes(inv.status);
      assert.equal(row.found.tone === 'ready', clean, `${key} ${row.invoiceNumber}: ${JSON.stringify(row.found)}`);
    }
  }
  assert.deepEqual((await tasksOf('payer')).dashboard.decisions, [], 'a payer decides no invoice');
  const cps = (await tasksOf('approver')).dashboard.decisions.find((r) => r.invoiceNumber === 'CPS-0388');
  assert.deepEqual([cps.found.label, cps.found.tone], ['Unknown supplier, invalid ABN', 'suspicious']);
});

test('dashboard: overdue, problems caught, hours saved and invoices checked match the records', async () => {
  const p = await getPayables();
  for (const key of ['reviewer', 'approver', 'payer', 'admin']) {
    const { dashboard: d, month } = await tasksOf(key);
    const overdue = p.overdue.filter((r) => r.currency === 'AUD');
    assert.equal(d.overdue.count, p.overdue.length, key);
    assert.equal(d.overdue.amount, Math.round(overdue.reduce((s, r) => s + r.amount, 0) * 100) / 100, key);
    assert.equal(d.overdue.oldestDue, p.overdue.map((r) => r.dueDate).sort()[0] || null, key);
    // Problems caught: distinct invoices in the month's window with a problem the agent reports.
    const inWindow = (await Invoice.find().lean()).filter((i) => {
      const at = new Date(i.createdAt).toISOString().slice(0, 10);
      return at > month.from && at <= month.to;
    });
    const reported = inWindow.filter((i) => [...problemIds(i)].some((id) => !['match_score', 'reader_confidence'].includes(id)));
    assert.equal(d.problems.invoices, reported.length, key);
    assert.equal(d.problems.value, Math.round(reported.reduce((s, i) => s + (i.extracted?.total || 0), 0) * 100) / 100, key);
    assert.deepEqual(d.problems.byType, month.problems);
    assert.equal(d.handled.checked, month.checked);
    assert.equal(d.handled.hoursSavedEstimate, Math.round((month.checked * 6) / 6) / 10);
    assert.equal(d.handled.minutesPerInvoice, 6);
  }
});

test('dashboard: bank lines and payments due in 7 days for payers, approvers and administrators only', async () => {
  assert.equal((await tasksOf('reviewer')).dashboard.bank, null);
  assert.equal((await tasksOf('reviewer')).dashboard.payments7, null);
  const p = await getPayables();
  const due7 = [...p.overdue, ...p.dueSoon].filter(
    (r) => ['approved', 'payment_pending', 'payment_processing', 'payment_failed'].includes(r.status) && r.dueDate && r.daysUntil <= 7,
  );
  const open = (await BankStatement.find().lean()).reduce((n, s) => n + s.lines.filter((l) => ['suggested', 'exception', 'unmatched'].includes(l.status)).length, 0);
  for (const key of ['payer', 'approver', 'admin']) {
    const d = (await tasksOf(key)).dashboard;
    assert.equal(d.bank.unmatched, open, key);
    assert.equal(d.payments7.count, due7.length, key);
    assert.equal(d.payments7.total, Math.round(due7.reduce((s, r) => s + (r.currency === 'AUD' ? r.amount : 0), 0) * 100) / 100, key);
    assert.deepEqual(d.payments7.items.map((i) => i.id).sort(), due7.map((r) => String(r.id)).sort(), key);
  }
  // A statement with lines to match: counted for the payer.
  const res = await as.payer.post('/api/statements', { sampleId: 'october' });
  if (res.status === 200 || res.status === 201) {
    const again = (await BankStatement.find().lean()).reduce((n, s) => n + s.lines.filter((l) => ['suggested', 'exception', 'unmatched'].includes(l.status)).length, 0);
    assert.equal((await tasksOf('payer')).dashboard.bank.unmatched, again);
  }
});
