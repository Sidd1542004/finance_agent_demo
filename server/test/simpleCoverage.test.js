// Simple mode covers every non-admin action (docs/simple-view-checklist.md), and
// Full view is for administrators only. The new Simple pages add no business rules:
// these tests walk the endpoints they call, for each role, and check that the
// server, not the screen, decides (allowed, refused, a note required, a 409).
// Hiding Full view is a presentation choice: the admin-only endpoints refuse
// everyone else, whatever screen they come from.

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
const { renderInvoiceText, sampleInvoices, sampleStatement } = await import('../src/seed/data.js');
const HARBOUR = '57600410275';
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.data));
  return res.data;
};
const who = {};
for (const key of ['reviewer', 'approver', 'payer', 'admin']) who[key] = await t.signIn(key);
const { reviewer, approver, payer, admin } = who;
const today = () => new Date().toISOString().slice(0, 10);
let failedId = null; // the invoice whose payment failed, paid later for the recovery test

async function added(sampleId = 'clean') {
  return ok(await reviewer.post('/api/invoices', { sampleId }), 201).invoice._id;
}
// Each test approves a different sample, so no purchase order runs out of quantity.
async function approved(sampleId) {
  const id = await added(sampleId);
  let res = await approver.post(`/api/invoices/${id}/actions/approve`, { note: 'Checked.' });
  if (res.status === 409 && /duplicate/.test(res.data.error)) {
    // The same sample again looks like a duplicate: an approver clears it first (the existing rule).
    ok(await approver.post(`/api/invoices/${id}/actions/clear_duplicate`, { note: 'A separate delivery.' }));
    res = await approver.post(`/api/invoices/${id}/actions/approve`, { note: 'Checked.' });
  }
  // The purchase order's quantity is used up by earlier copies: approve what arrived (the existing rule).
  if (res.status === 409 && /More is invoiced/.test(res.data.error)) res = await approver.post(`/api/invoices/${id}/actions/approve_received`, { note: 'What arrived.' });
  ok(res);
  return id;
}
async function scheduledByCheque(sampleId) {
  const id = await approved(sampleId);
  ok(await payer.post(`/api/invoices/${id}/actions/schedule_payment`, { method: 'Cheque', scheduledFor: today(), note: 'Cheque run' }));
  return id;
}
const offered = async (client, id) =>
  ok(await client.get(`/api/invoices/${id}`))
    .actions.filter((a) => a.enabled && a.permitted)
    .map((a) => a.id);

test('invoices page: every role lists every invoice (search and status are filtered on screen)', async () => {
  const id = await added('quantity-variance');
  for (const c of [reviewer, approver, payer]) {
    const page = ok(await c.get('/api/invoices?filter=all&limit=200'));
    assert.ok(
      page.items.some((i) => String(i._id) === String(id)),
      'the new invoice is listed',
    );
    assert.ok(
      page.items.every((i) => i.status && i.extracted),
      'what the list shows',
    );
    // The invoice page: its detail, its state in plain words and its history.
    ok(await c.get(`/api/invoices/${id}`));
    ok(await c.get(`/api/invoices/${id}/state`));
    ok(await c.get(`/api/audit?subjectId=${id}`));
  }
});

test('invoice page, More actions: reverse approval and reopen (approver), with their note rule, a 409, the wrong role refused', async () => {
  const id = await approved('clean');
  assert.ok((await offered(approver, id)).includes('reverse_approval'));
  assert.ok(!(await offered(reviewer, id)).includes('reverse_approval'), 'not offered to a reviewer');
  assert.equal((await reviewer.post(`/api/invoices/${id}/actions/reverse_approval`, { note: 'x' })).status, 403);
  assert.equal((await approver.post(`/api/invoices/${id}/actions/reverse_approval`, {})).status, 400, 'a note is required');
  assert.equal(ok(await approver.post(`/api/invoices/${id}/actions/reverse_approval`, { note: 'Approved in error.' })).invoice.status, 'rejected');
  assert.equal((await approver.post(`/api/invoices/${id}/actions/reverse_approval`, { note: 'again' })).status, 409, 'changed since');

  assert.ok((await offered(approver, id)).includes('reopen'));
  assert.equal((await payer.post(`/api/invoices/${id}/actions/reopen`, { note: 'x' })).status, 403);
  assert.equal(ok(await approver.post(`/api/invoices/${id}/actions/reopen`, { note: 'Supplier sent the slip.' })).invoice.status, 'needs_review');
  // Back in the queue: the reviewer's More actions offer Process again.
  assert.ok((await offered(reviewer, id)).includes('rerun'));
});

test('invoice page, More actions: cancel when approved (approver only)', async () => {
  const id = await approved('service-no-slip');
  assert.ok((await offered(approver, id)).includes('cancel'));
  assert.equal((await payer.post(`/api/invoices/${id}/actions/cancel`, { note: 'x' })).status, 403);
  assert.equal((await approver.post(`/api/invoices/${id}/actions/cancel`, {})).status, 400);
  assert.equal(ok(await approver.post(`/api/invoices/${id}/actions/cancel`, { note: 'Ordered twice.' })).invoice.status, 'cancelled');
});

test('invoice page, More actions: mark the payment failed (payer), then payment notices: the payer drafts, the approver cannot', async () => {
  const id = await scheduledByCheque('over-limit');
  assert.ok((await offered(payer, id)).includes('payment_failed'));
  assert.equal((await approver.post(`/api/invoices/${id}/actions/payment_failed`, { note: 'x' })).status, 403);
  assert.equal((await payer.post(`/api/invoices/${id}/actions/payment_failed`, {})).status, 400);
  assert.equal(ok(await payer.post(`/api/invoices/${id}/actions/payment_failed`, { note: 'The cheque bounced.' })).invoice.status, 'payment_failed');

  // Payment history: payers and approvers list and open payments.
  const failed = ok(await payer.get('/api/payments?status=failed')).items;
  const payment = failed.find((p) => String(p.invoiceId) === String(id));
  assert.ok(payment, JSON.stringify(failed));
  ok(await approver.get('/api/payments?status=failed'));
  ok(await approver.get(`/api/payments/${payment._id}`));
  // Drafting a notice: the payer may; an approver is refused (approvers send).
  assert.equal((await approver.post(`/api/payments/${payment._id}/notices`, { kind: 'payment_failed' })).status, 403);
  // The payer's role is allowed; a cheque has no notice (the existing rule: bank payments only), so a 409.
  const drafted = await payer.post(`/api/payments/${payment._id}/notices`, { kind: 'payment_failed' });
  assert.notEqual(drafted.status, 403, JSON.stringify(drafted.data));
  assert.equal(drafted.status, 409);
  assert.match(drafted.data.error, /simulated bank/);
  failedId = id;
});

test('invoice page, More actions: start and close recovery on a paid invoice (approver), after the failed payment is paid', async () => {
  // The invoice whose cheque failed above: scheduled again, then paid.
  const id = failedId;
  assert.ok(id, 'the payment-failed test ran first');
  ok(await payer.post(`/api/invoices/${id}/actions/schedule_payment`, { method: 'Cheque', scheduledFor: today(), note: 'A new cheque' }));
  const detail = ok(await payer.get(`/api/invoices/${id}`));
  const amount = detail.invoice.extracted.total;
  ok(await payer.post(`/api/invoices/${id}/actions/record_payment`, { amount, paidOn: today(), method: 'Cheque', reference: 'CHQ 100231', note: 'Cleared.' }));
  assert.ok((await offered(approver, id)).includes('start_recovery'));
  assert.equal((await payer.post(`/api/invoices/${id}/actions/start_recovery`, { note: 'x' })).status, 403);
  ok(await approver.post(`/api/invoices/${id}/actions/start_recovery`, { note: 'Paid twice; asked for a refund.' }));
  assert.ok((await offered(approver, id)).includes('close_recovery'));
  ok(await approver.post(`/api/invoices/${id}/actions/close_recovery`, { note: 'Refund received.' }));
});

test('bank statements: the payer uploads or pastes and processes again; the approver looks only', async () => {
  const csv = sampleStatement.csv;
  assert.equal((await approver.post('/api/statements', { text: csv })).status, 403);
  assert.equal((await reviewer.post('/api/statements', { text: csv })).status, 403);
  const st = ok(await payer.post('/api/statements', { text: csv }), 201).statement;
  assert.ok(st._id);
  ok(await approver.get('/api/statements'));
  ok(await approver.get(`/api/statements/${st._id}`));
  // Process again is for statements that could not be reconciled, and for payers.
  assert.equal((await approver.post(`/api/statements/${st._id}/rerun`)).status, 403);
  if (st.status !== 'failed') assert.equal((await payer.post(`/api/statements/${st._id}/rerun`)).status, 409);
});

test('suppliers: every role lists them; reviewers see no bank details; the payer proposes and withdraws', async () => {
  const proposal = { accountName: 'Harbour Office Supplies (SIMULATED)', bsb: '999-004', accountNumber: '57600411', reason: 'Letter on letterhead, confirmed by phone.' };
  assert.equal((await reviewer.post(`/api/suppliers/${HARBOUR}/beneficiary-changes`, proposal)).status, 403);
  assert.equal((await approver.post(`/api/suppliers/${HARBOUR}/beneficiary-changes`, proposal)).status, 403);
  const change = ok(await payer.post(`/api/suppliers/${HARBOUR}/beneficiary-changes`, proposal), 201);

  const seen = ok(await reviewer.get('/api/suppliers'));
  assert.ok(seen.items.length > 0);
  const text = JSON.stringify(seen);
  assert.ok(!text.includes('57600411') && !text.includes('999-004'), 'no bank digits for a reviewer');
  ok(await approver.get('/api/suppliers'));

  // Withdraw: the proposer may; a reviewer may not; a second withdrawal is a 409.
  assert.equal((await reviewer.post(`/api/beneficiary-changes/${change.id}/reject`, { note: 'x' })).status, 403);
  ok(await payer.post(`/api/beneficiary-changes/${change.id}/reject`, { note: 'Wrong account, withdrawn.' }));
  assert.equal((await payer.post(`/api/beneficiary-changes/${change.id}/reject`, { note: 'again' })).status, 409);
});

test('supplier emails: Process again for reviewers; a payer is refused', async () => {
  const q = ok(await reviewer.post('/api/queries', { sampleId: 'dispute' }), 201).query;
  assert.equal(q.status, 'needs_person');
  assert.equal((await payer.post(`/api/queries/${q._id}/rerun`)).status, 403);
  ok(await reviewer.post(`/api/queries/${q._id}/rerun`));
});

test('add an invoice: paste the text (reviewers); approvers and payers are refused', async () => {
  const text = renderInvoiceText(sampleInvoices.find((x) => x.id === 'unknown-supplier'));
  assert.equal((await payer.post('/api/invoices', { text })).status, 403);
  assert.equal((await approver.post('/api/invoices', { text })).status, 403);
  const added = ok(await reviewer.post('/api/invoices', { text }), 201);
  assert.ok(added.invoice._id);
  assert.notEqual(added.invoice.status, 'approved', 'adding never approves');
});

test('Ask the agent: open to every role (the answers are scoped by the server, see orchestratorAsk.test.js)', async () => {
  for (const [key, c] of Object.entries(who)) {
    const res = await c.post('/api/orchestrator/ask', { question: 'What is waiting for me?' });
    assert.ok(![401, 403].includes(res.status), `${key}: ${res.status} ${JSON.stringify(res.data)}`);
  }
});

test('reports: an approver writes a chosen month and lists past reports', async () => {
  const written = ok(await approver.post('/api/reports', { month: '2026-11' }), 201);
  assert.equal(written.report.month, '2026-11');
  const list = ok(await approver.get('/api/reports?limit=24')).items;
  assert.ok(list.some((r) => String(r._id) === String(written.report._id)));
  assert.equal((await approver.post('/api/reports', { month: 'November' })).status, 400, 'a month is checked');
});

test('Full view is not a security boundary: non-admins calling admin endpoints get 403', async () => {
  for (const [key, c] of Object.entries({ reviewer, approver, payer })) {
    assert.equal((await c.get('/api/admin/users')).status, 403, `${key}: users`);
    assert.equal(
      (await c.post('/api/admin/users', { email: 'x@test.example', name: 'X', password: 'a long password 123', roles: ['admin'] })).status,
      403,
      `${key}: create a user`,
    );
    assert.equal((await c.put('/api/settings/policy', { matchThreshold: 0.5 })).status, 403, `${key}: settings`);
    assert.equal((await c.post('/api/ingestion/gmail/connect')).status, 403, `${key}: mailbox connection`);
    assert.equal((await c.post('/api/admin/run-due')).status, 403, `${key}: run due payments`);
    assert.equal((await c.post('/api/reset', { confirm: 'RESET' })).status, 403, `${key}: reset`);
  }
  ok(await admin.get('/api/admin/users'));
});

test('the month-end report CSV is for administrators only; approvers still read the report on screen', async () => {
  const { report } = ok(await approver.post('/api/reports', { month: '2026-11' }), 201);
  const csv = `/api/reports/${report._id}/csv`;
  assert.equal((await t.client().get(csv)).status, 401, 'signed out');
  for (const [key, c] of Object.entries({ reviewer, approver, payer })) assert.equal((await c.get(csv)).status, 403, key);
  ok(await approver.get(`/api/reports/${report._id}`));
  assert.match(ok(await admin.get(csv)), /^Section,Item,Value\r\n/);
});
