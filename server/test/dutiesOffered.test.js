// Segregation of duties in what is OFFERED, not only in what is refused: with
// SEGREGATE_DUTIES on, the person who approved an invoice is not offered its
// payment actions (schedule, record) in GET /api/invoices/:id, the list every
// screen reads (the payment run, the invoice page, More actions, Full view), and
// is told why; another payer is offered them. With the rule off, both are.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../test-support/app.js';
import { allowedActions, SAME_PERSON_PAYS } from '../src/agent/finance/lifecycle.js';
import { person } from '../test-support/actors.js';

const t = await startApp();
test.after(t.stop);
const { loadDemoMonth } = await import('../src/services/demo.js');
await loadDemoMonth();
const { Invoice } = await import('../src/models/index.js');
const { config } = await import('../src/config.js');

const as = {};
for (const key of ['payer', 'approverPayer', 'admin']) as[key] = await t.signIn(key);
const withDuties = async (on, fn) => {
  const before = config.policy.segregateDuties;
  config.policy.segregateDuties = on;
  try {
    return await fn();
  } finally {
    config.policy.segregateDuties = before;
  }
};
const offered = async (key, id, actionId) => {
  const res = await as[key].get(`/api/invoices/${id}`);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data.actions.find((a) => a.id === actionId);
};

test('allowedActions: with duties segregated the approver is not permitted to pay, with the reason; another payer is; off, both are', () => {
  const approver = person('Ada A', ['admin']);
  const payer = person('Sam K', ['payer']);
  const invoice = { status: 'approved', checks: [], approval: { decidedBy: approver.name, decidedById: approver.id } };
  const policy = (segregateDuties) => ({ segregateDuties });
  const schedule = (actor, on) => allowedActions(invoice, { actor, policy: policy(on) }).find((a) => a.id === 'schedule_payment');

  const own = schedule(approver, true);
  assert.equal(own.enabled, true, 'the invoice itself can be scheduled');
  assert.equal(own.permitted, false, 'but not by the person who approved it');
  assert.equal(own.reason, SAME_PERSON_PAYS);
  assert.equal(own.blockedBy, 'segregation_of_duties');
  assert.equal(schedule(payer, true).permitted, true, 'another payer');
  assert.equal(schedule(payer, true).blockedBy, undefined);
  assert.equal(schedule(approver, false).permitted, true, 'rule off: the approver too');
  assert.equal(schedule(approver, false).reason, null);
  // Non-payer actions are not touched by the rule.
  const reverse = allowedActions(invoice, { actor: approver, policy: policy(true) }).find((a) => a.id === 'reverse_approval');
  assert.equal(reverse.permitted, true);
});

test('allowedActions: record payment on a scheduled invoice follows the same rule', () => {
  const approver = person('Ada A', ['admin']);
  const invoice = { status: 'payment_pending', checks: [], approval: { decidedBy: approver.name, decidedById: approver.id } };
  const ctx = (segregateDuties) => ({ actor: approver, policy: { segregateDuties }, payment: { status: 'queued', route: 'manual', method: 'Cheque', amount: 100 } });
  for (const id of ['record_payment', 'reschedule_payment', 'cancel_payment']) {
    const on = allowedActions(invoice, ctx(true)).find((a) => a.id === id);
    if (!on) continue;
    assert.equal(on.permitted, false, `${id}: not the approver`);
    assert.equal(allowedActions(invoice, ctx(false)).find((a) => a.id === id).permitted, true, `${id}: rule off`);
  }
});

test('GET /api/invoices/:id: the approver is not offered Schedule payment (rule on), the payer is; off, both are; and the offer matches what the server allows', async () => {
  const bg = await Invoice.findOne({ 'extracted.invoiceNumber': 'BG-2026-0977' }).lean();
  const approved = await as.approverPayer.post(`/api/invoices/${bg._id}/actions/approve`, { note: 'Checked against the purchase order.' });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));

  await withDuties(true, async () => {
    const own = await offered('approverPayer', bg._id, 'schedule_payment');
    assert.equal(own.permitted, false);
    assert.equal(own.blockedBy, 'segregation_of_duties');
    assert.equal(own.reason, SAME_PERSON_PAYS);
    const other = await offered('payer', bg._id, 'schedule_payment');
    assert.equal(other.enabled && other.permitted, true, 'the payer is offered it');
    // What is offered and what is allowed agree: the approver is refused, as before.
    const refused = await as.approverPayer.post(`/api/invoices/${bg._id}/actions/schedule_payment`, { method: 'Cheque' });
    assert.equal(refused.status, 403);
    assert.match(refused.data.error, /approved an invoice cannot also schedule/);
  });
  await withDuties(false, async () => {
    for (const key of ['approverPayer', 'payer']) {
      const a = await offered(key, bg._id, 'schedule_payment');
      assert.equal(a.enabled && a.permitted, true, `${key}: rule off`);
      assert.equal(a.blockedBy, undefined);
    }
  });
  assert.equal((await Invoice.findById(bg._id).lean()).status, 'approved', 'nothing was scheduled');
});

test('my tasks agree: the approver’s invoice is not in their payments to schedule (rule on), it is in the payer’s', async () => {
  const bg = await Invoice.findOne({ 'extracted.invoiceNumber': 'BG-2026-0977' }).lean();
  await withDuties(true, async () => {
    const mine = (await as.approverPayer.get('/api/my-tasks')).data.tasks.payments.ids;
    const theirs = (await as.payer.get('/api/my-tasks')).data.tasks.payments.ids;
    assert.ok(!mine.includes(String(bg._id)));
    assert.ok(theirs.includes(String(bg._id)));
  });
});
