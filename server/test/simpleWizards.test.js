// Simple mode, Stage 2: each wizard's sequence of calls, end to end on the real
// app. The wizards add no business rules: these tests walk the same endpoints the
// screens call and check the main path, a 409 halfway through (someone else got
// there first), the wrong role refused, the data a first step needs to show its
// problems, and an audit entry written as the signed-in person.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../test-support/app.js';

const t = await startApp({
  BUSINESS_DAYS: 'Mon-Sun',
  PAYMENT_CUTOFF: '23:59',
  PAYMENT_DEFAULT_TIME: '00:00',
  BANK_HOLIDAYS: '2000-01-01',
  SIM_BANK_DELAY_SECONDS: '0',
});
test.after(t.stop);
const { AuditEvent } = await import('../src/models/index.js');
const BLUEGUM = '36600733916';
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.data));
  return res.data;
};

/** The audit entries written by this person since `since`. */
const auditedBy = (name, since) => AuditEvent.find({ actor: name, at: { $gte: since } }).lean();

async function invoice(sampleId) {
  const reviewer = await t.signIn('reviewer');
  return ok(await reviewer.post('/api/invoices', { sampleId }), 201).invoice._id;
}
const inDays = (n) => new Date(Date.now() + n * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
let scheduledId = null; // scheduled by the payment run below, for a future date, so it stays queued

async function approved(sampleId = 'clean') {
  const id = await invoice(sampleId);
  const approver = await t.signIn('approver');
  const first = await approver.post(`/api/invoices/${id}/actions/approve`, { note: 'Checked.' });
  if (first.status === 409 && /duplicate/.test(first.data.error)) {
    // The same sample again looks like a duplicate: an approver clears it first, with a note (the existing rule).
    ok(await approver.post(`/api/invoices/${id}/actions/clear_duplicate`, { note: 'A separate delivery, same amount.' }));
    ok(await approver.post(`/api/invoices/${id}/actions/approve`, { note: 'Checked.' }));
  } else ok(first);
  return id;
}

test('payment run: what is due, the warnings data, schedule; a second schedule is a 409; a reviewer is refused', async () => {
  const id = await approved();
  const payer = await t.signIn('payer');
  const reviewer = await t.signIn('reviewer');

  // Step 1 "What's due": the approved invoice is listed for the payer.
  const due = ok(await payer.get('/api/invoices?filter=pay'));
  assert.ok(due.items.some((i) => i._id === id));
  // Step 2 "Check the warnings": the supplier's bank state and the simulated account are readable.
  const suppliers = ok(await payer.get('/api/suppliers')).items;
  assert.ok(suppliers.every((s) => ['verified', 'unverified', 'change_pending'].includes(s.state)));
  const account = ok(await payer.get('/api/sim-bank/account'));
  assert.ok(Number.isFinite(account.balance));

  // Step 3 "Schedule": the wrong role first, then the payer.
  assert.equal((await reviewer.post(`/api/invoices/${id}/actions/schedule_payment`, { method: 'EFT' })).status, 403);
  const since = new Date();
  const done = ok(await payer.post(`/api/invoices/${id}/actions/schedule_payment`, { method: 'EFT', scheduledFor: inDays(10), note: 'Payment run' }));
  assert.equal(done.invoice.status, 'payment_pending');
  scheduledId = id;
  // Someone else scheduled it first: the wizard gets a 409 and reloads, nothing is scheduled twice.
  const again = await payer.post(`/api/invoices/${id}/actions/schedule_payment`, { method: 'EFT' });
  assert.equal(again.status, 409);
  const entries = await auditedBy('Sam Payer', since);
  assert.ok(
    entries.some((e) => e.subjectId === id),
    'audited as the payer',
  );
});

test('scheduled payments: cancel needs a note; reschedule; a reviewer is refused', async () => {
  const id = scheduledId;
  assert.ok(id, 'the payment run scheduled one');
  const payer = await t.signIn('payer');
  const reviewer = await t.signIn('reviewer');
  const queued = ok(await payer.get('/api/payments?status=queued'));
  assert.ok(queued.items.some((p) => String(p.invoiceId) === id || p.invoice?._id === id || p.invoice === id));

  ok(await payer.post(`/api/invoices/${id}/actions/reschedule_payment`, { scheduledFor: inDays(12) }));
  assert.equal((await reviewer.post(`/api/invoices/${id}/actions/cancel_payment`, { note: 'x' })).status, 403);
  assert.equal((await payer.post(`/api/invoices/${id}/actions/cancel_payment`, {})).status, 400, 'a note is required');
  const since = new Date();
  ok(await payer.post(`/api/invoices/${id}/actions/cancel_payment`, { note: 'Supplier asked us to wait.' }));
  assert.equal((await payer.post(`/api/invoices/${id}/actions/cancel_payment`, { note: 'Again.' })).status, 409, 'already cancelled');
  assert.ok((await auditedBy('Sam Payer', since)).some((e) => e.subjectId === id));
});

test('bank-detail change: propose, reveal with a reason (audited), approve; the proposer cannot approve; a second decision is a 409', async () => {
  const payer = await t.signIn('payer');
  const approver = await t.signIn('approver');
  const reviewer = await t.signIn('reviewer');
  const details = { accountName: 'Bluegum IT (SIMULATED)', bsb: '999-003', accountNumber: '33916001', reason: 'Confirmed by phone on a number from our records.' };

  // "Propose new bank details": payers and admins only.
  assert.equal((await reviewer.post(`/api/suppliers/${BLUEGUM}/beneficiary-changes`, details)).status, 403);
  const change = ok(await payer.post(`/api/suppliers/${BLUEGUM}/beneficiary-changes`, details), 201);

  // Step 1 "What changed": masked, with who proposed it and where it came from.
  const listed = ok(await approver.get('/api/suppliers')).items.find((s) => s.abn === BLUEGUM);
  assert.equal(listed.state, 'change_pending');
  assert.equal(listed.pending.proposedBy, 'Sam Payer');
  assert.ok(listed.pending.reason);
  assert.equal(listed.pending.details.accountNumber, '•••001', 'masked by default');

  // Step 2 "Verify": reveal needs a reason and is audited.
  assert.equal((await approver.post(`/api/suppliers/${BLUEGUM}/bank-details/reveal`, { target: 'pending' })).status, 400);
  assert.equal((await reviewer.post(`/api/suppliers/${BLUEGUM}/bank-details/reveal`, { target: 'pending', reason: 'x' })).status, 403);
  const since = new Date();
  ok(await approver.post(`/api/suppliers/${BLUEGUM}/bank-details/reveal`, { target: 'pending', reason: 'Checking the call-back record.' }));

  // Step 3 "Approve or reject": segregation of duties is unchanged.
  assert.equal((await payer.post(`/api/beneficiary-changes/${change.id}/approve`, { note: 'mine' })).status, 403);
  ok(await approver.post(`/api/beneficiary-changes/${change.id}/approve`, { note: 'Matches the call-back.' }));
  const second = await approver.post(`/api/beneficiary-changes/${change.id}/reject`, { note: 'Too late.' });
  assert.equal(second.status, 409, 'already decided');
  const entries = await auditedBy('Priya Approver', since);
  assert.ok(
    entries.some((e) => e.action === 'bank_details_revealed'),
    'the reveal is audited',
  );
  assert.ok(entries.length >= 2, 'and so is the approval');
});

test('supplier email: what they asked, the reply, send; a second send is a 409; a payer is refused; a bank request is never answered', async () => {
  const reviewer = await t.signIn('reviewer');
  const payer = await t.signIn('payer');
  const created = ok(await reviewer.post('/api/queries', { sampleId: 'dispute' }), 201).query;
  assert.equal(created.status, 'needs_person');
  const id = created._id;
  // Step 1 needs the understood request; step 2 the drafted reply (from the records).
  const detail = ok(await reviewer.get(`/api/queries/${id}`));
  const query = detail.query || detail;
  assert.ok(query.understood?.intent, 'what they asked');

  assert.equal((await payer.post(`/api/queries/${id}/resolution`, { action: 'close', note: 'x' })).status, 403);
  const since = new Date();
  const body = query.draft?.body || 'Thank you, we will be in touch.';
  ok(await reviewer.post(`/api/queries/${id}/resolution`, { action: 'send', body }));
  assert.equal((await reviewer.post(`/api/queries/${id}/resolution`, { action: 'send', body })).status, 409, 'already answered');
  assert.ok((await auditedBy('Rita Reviewer', since)).some((e) => e.subjectId === id));

  const bank = ok(await reviewer.post('/api/queries', { sampleId: 'bank-change' }), 201).query;
  assert.equal(bank.status, 'needs_person', 'held for a person: the wizard sends it to the bank-detail check');
  assert.equal(bank.understood?.intent, 'bank_details_change');
});

test('reconciliation: one line at a time, confirm or not this one; a second answer is a 409; an approver is refused', async () => {
  const payer = await t.signIn('payer');
  const approver = await t.signIn('approver');
  const statement = ok(await payer.post('/api/statements', { sampleId: 'october' }), 201).statement;
  const open = statement.lines.filter((l) => ['suggested', 'exception', 'unmatched'].includes(l.status));
  assert.ok(open.length >= 1, 'the sample has lines waiting for a person');
  const line = open[0];
  const url = `/api/statements/${statement._id}/lines/${line.n}/resolution`;

  assert.equal((await approver.post(url, { action: 'dismiss', note: 'x' })).status, 403, 'approvers only look');
  assert.equal((await payer.post(url, { action: 'dismiss' })).status, 400, '"Not this one" needs a note');
  const since = new Date();
  ok(await payer.post(url, { action: 'dismiss', note: 'Not ours: a bank fee.' }));
  assert.equal((await payer.post(url, { action: 'dismiss', note: 'Again.' })).status, 409, 'already answered');
  assert.ok((await auditedBy('Sam Payer', since)).length >= 1);
});

test('review wizard, More actions: edit fields, link a purchase order, process again, cancel; each with its note rule', async () => {
  const reviewer = await t.signIn('reviewer');
  const approver = await t.signIn('approver');
  const payer = await t.signIn('payer');
  const id = await invoice('no-po');
  const detail = ok(await reviewer.get(`/api/invoices/${id}`));
  const offered = detail.actions.filter((a) => ['edit_fields', 'link_po', 'rerun', 'cancel'].includes(a.id) && a.enabled && a.permitted).map((a) => a.id);
  for (const id of ['edit_fields', 'link_po', 'rerun']) assert.ok(offered.includes(id), JSON.stringify(offered));
  const forApprover = ok(await approver.get(`/api/invoices/${id}`)).actions.find((a) => a.id === 'cancel');
  assert.ok(forApprover.enabled && forApprover.permitted && forApprover.noteRequired, 'cancel is offered to the approver, with a note');

  // The History section reads the invoice's audit trail.
  const history = ok(await reviewer.get(`/api/audit?subjectId=${id}&limit=100`));
  assert.ok((history.items || history).length >= 1);

  assert.equal((await payer.post(`/api/invoices/${id}/actions/link_po`, { poNumber: 'PO-1' })).status, 403);
  assert.equal((await reviewer.post(`/api/invoices/${id}/actions/cancel`, { note: 'x' })).status, 403, 'cancelling is for approvers');
  assert.equal((await approver.post(`/api/invoices/${id}/actions/cancel`, {})).status, 400, 'a reason is required');
  const since = new Date();
  ok(await approver.post(`/api/invoices/${id}/actions/cancel`, { note: 'Sent to us by mistake.' }));
  assert.equal((await approver.post(`/api/invoices/${id}/actions/cancel`, { note: 'Again.' })).status, 409, 'already cancelled');
  assert.ok((await auditedBy('Priya Approver', since)).some((e) => e.subjectId === id));
});

test('reports: the month-end report and the daily summary are read-only, for approvers and administrators', async () => {
  for (const who of ['approver', 'admin']) {
    const c = await t.signIn(who);
    const daily = ok(await c.get('/api/daily-summary'));
    assert.ok(daily.subject && daily.text, who);
    assert.ok(daily.counts && typeof daily.counts === 'object');
    ok(await c.get('/api/reports'));
  }
  for (const who of ['reviewer', 'payer']) {
    const c = await t.signIn(who);
    assert.equal((await c.get('/api/daily-summary')).status, 403, who);
    assert.equal((await c.get('/api/reports')).status, 403, who);
  }
  const anon = t.client();
  assert.equal((await anon.get('/api/daily-summary')).status, 401);
});
