// The agent's automations (services/automation.js), end to end on the real app:
// each rule with its switch on, and with it off; that the agent's account can never
// approve; and what administrators see. The tests start with every automation off
// (AGENT_AUTOMATION=off in test-support/isolate.js) and switch on what they test.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../test-support/app.js';

const t = await startApp({
  BUSINESS_DAYS: 'Mon-Sun',
  PAYMENT_CUTOFF: '23:59',
  PAYMENT_DEFAULT_TIME: '00:00',
  BANK_HOLIDAYS: '2000-01-01',
  SIM_BANK_DELAY_SECONDS: '0',
  SEGREGATE_DUTIES: 'true',
});
test.after(t.stop);

const { Invoice, Payment, SupplierDispute, OutboxMessage, AuditEvent, VendorQuery, GoodsReceipt } = await import('../src/models/index.js');
const { renderInvoiceText, findSample } = await import('../src/seed/data.js');
const { processInvoice, runAction } = await import('../src/services/invoices.js');
const automation = await import('../src/services/automation.js');
const { AGENT, afterAgent, tick, businessDaysBetween, senderAddress } = automation;
const { assertAction, AGENT_NEVER } = await import('../src/agent/finance/lifecycle.js');

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.data));
  return res.data;
};
const admin = await t.signIn('admin');
const reviewer = await t.signIn('reviewer');
const approver = await t.signIn('approver');
const payer = await t.signIn('payer');

const ALL_OFF = { autoSchedulePayments: false, autoRejectDuplicates: false, autoSupplierQueries: false, autoRecheck: false, autoRejectUnmatched: false };
/** Set the automation switches (every one not given is off), as an administrator in Settings. */
async function automate(on = {}) {
  const current = ok(await admin.get('/api/settings/policy'));
  // Pasted text is read at 90% confidence by the rules reader (the samples' own path reads at 100%):
  // the floor is set below that, so the tests' invoices land where the samples do.
  // The payment limit is set out of the way, except in the tests of the limit itself.
  const wanted = { ...ALL_OFF, confidenceFloor: 85, autoScheduleMaxAmount: 1000000, ...on };
  const changed = Object.fromEntries(Object.entries(wanted).filter(([k, v]) => current.fields.find((f) => f.key === k)?.value !== v));
  if (!Object.keys(changed).length) return;
  ok(await admin.put('/api/settings/policy', { ...changed, expectedVersion: current.version, reason: 'Testing the agent’s automations.' }));
}

let serial = 0;
const MONTHS = ['Jul', 'Aug', 'Sep', 'Oct'];
/**
 * A sample invoice as pasted text, with its own invoice number and date unless `same` (so the
 * tests' invoices are not look-alikes of each other).
 */
async function submit(sampleId, over = {}, { same = false } = {}) {
  const sample = findSample(sampleId);
  serial += 1;
  const own = same ? {} : { invoiceNumber: `${sample.invoiceNumber}-T${serial}`, invoiceDate: `${1 + (serial % 28)} ${MONTHS[Math.floor(serial / 28) % 4]} 2026` };
  const text = renderInvoiceText({ ...sample, ...own, ...over });
  const created = ok(await reviewer.post('/api/invoices', { text }), 201);
  return { id: created.invoice._id, text, detail: ok(await reviewer.get(`/api/invoices/${created.invoice._id}`)) };
}
/** Earlier tests' invoices against this purchase order stop counting (as if cancelled), so a test starts from a clean order. */
const freePo = (poNumber) => Invoice.updateMany({ matchedPo: poNumber, status: { $nin: ['rejected', 'cancelled', 'failed'] } }, { $set: { status: 'cancelled' } });
/** Only this invoice's query is waiting for a reply (the others are marked resolved). */
const onlyQueryFor = (invoiceId) => SupplierDispute.updateMany({ invoiceId: { $ne: invoiceId }, status: 'sent' }, { $set: { status: 'resolved', open: false } });
const fresh = async (id) => ok(await admin.get(`/api/invoices/${id}`));
const doneKinds = (detail) => (detail.invoice.automation?.done || []).map((d) => d.kind);
const agentAudit = (id) => AuditEvent.find({ subjectId: String(id), actorId: 'system:agent' }).lean();
// A small PDF, as the slip a person attaches when recording a delivery.
const SLIP_PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
/** POST /api/goods-receipts as a form, as the app sends it: the fields, and the slip unless `file` is null. */
async function recordSlip(c, body, file = { buffer: SLIP_PDF, name: 'slip.pdf', type: 'application/pdf' }) {
  const form = new FormData();
  form.append('poNumber', body.poNumber);
  form.append('receivedOn', body.receivedOn);
  form.append('lines', JSON.stringify(body.lines));
  if (file) form.append('file', new Blob([file.buffer], { type: file.type }), file.name);
  const res = await fetch(`${t.base}/api/goods-receipts`, { method: 'POST', headers: { cookie: c.cookie, 'X-FOA-Request': '1' }, body: form });
  return { status: res.status, data: await res.json() };
}

test('the agent’s account can reject, hold, process again and schedule a payment, and never approve, clear, reopen or reverse', async () => {
  await automate();
  const { id } = await submit('clean');
  for (const action of ['approve', 'approve_received', 'clear_duplicate', 'reopen', 'reverse_approval', 'cancel', 'record_payment', 'edit_fields', 'link_po']) {
    await assert.rejects(runAction(id, action, { note: 'Trying.' }, AGENT), (err) => err.status === 403 && err.message === AGENT_NEVER, action);
  }
  const inv = await Invoice.findById(id).lean();
  assert.throws(() => assertAction(inv, 'approve', { note: 'x' }, { actor: AGENT, policy: {} }), /never does this/);
  assert.equal((await fresh(id)).invoice.status, 'under_review', 'nothing changed');
});

test('settings: the five switches are listed, on by default, and only an administrator changes them (audited)', async () => {
  const settings = ok(await reviewer.get('/api/settings/policy'));
  const auto = settings.fields.filter((f) => f.group === 'automation' && f.type === 'switch');
  assert.deepEqual(
    auto.map((f) => f.key),
    ['autoSchedulePayments', 'autoRejectDuplicates', 'autoSupplierQueries', 'autoRecheck', 'autoRejectUnmatched'],
  );
  assert.ok(auto.every((f) => f.type === 'switch' && typeof f.help === 'string'));
  // Off here only because the tests start that way (AGENT_AUTOMATION=off); see config.js.
  assert.ok(auto.every((f) => f.default === false));
  const refused = await approver.put('/api/settings/policy', { autoRecheck: true, expectedVersion: settings.version, reason: 'Trying.' });
  assert.equal(refused.status, 403);
  await automate({ autoRecheck: true });
  const entry = await AuditEvent.findOne({ subjectKind: 'settings', action: 'policy_changed', detail: /Re-check when a delivery slip/ }).lean();
  assert.ok(entry, 'the change is audited');
  assert.equal(entry.actor, 'Ada Admin');
});

test('rule 1: after approval the agent schedules the EFT payment for the next slot; the approver is not the scheduler; a payer can cancel it', async () => {
  await automate({ autoSchedulePayments: true });
  await freePo('PO-2041');
  const { id } = await submit('clean');
  ok(await approver.post(`/api/invoices/${id}/actions/approve`, { note: 'Checked.' }));
  const d = await fresh(id);
  assert.equal(d.invoice.status, 'payment_pending');
  const p = await Payment.findOne({ invoiceId: id }).lean();
  assert.equal(p.method, 'EFT');
  assert.equal(p.route, 'bank');
  assert.equal(p.scheduledBy, 'Agent');
  assert.equal(p.scheduledById, 'system:agent');
  assert.equal(p.approvalSnapshot.decidedBy, 'Priya Approver', 'the approver approved; the agent scheduled');
  assert.ok(doneKinds(d).includes('scheduled'));
  assert.match(d.invoice.automation.done.find((x) => x.kind === 'scheduled').text, /scheduled by EFT for \d{4}-\d{2}-\d{2} at \d{2}:\d{2}/);
  const audit = await agentAudit(id);
  assert.ok(
    audit.some((e) => e.action === 'schedule_payment' && e.actor === 'Agent'),
    'the action itself is recorded as the agent’s',
  );
  assert.ok(audit.some((e) => e.action === 'auto_scheduled'));
  // With segregation of duties, the approver still cannot cancel or reschedule it; a payer can.
  const mine = d.actions.find((a) => a.id === 'cancel_payment');
  assert.equal((await approver.get(`/api/invoices/${id}`)).data.actions.find((a) => a.id === 'cancel_payment').permitted, false);
  assert.ok(mine);
  ok(await payer.post(`/api/invoices/${id}/actions/cancel_payment`, { note: 'Paying it with next week’s run instead.' }));
  assert.equal((await fresh(id)).invoice.status, 'approved');
});

test('rule 1: no verified bank details, or not enough cash: not scheduled, listed for administrators with the reason', async () => {
  await automate({ autoSchedulePayments: true });
  // Bluegum has no verified bank details in the sample data.
  await freePo('PO-2043');
  const { id: bluegum } = await submit('over-limit');
  ok(await approver.post(`/api/invoices/${bluegum}/actions/approve`, { note: 'Checked.' }));
  let d = await fresh(bluegum);
  assert.equal(d.invoice.status, 'approved');
  assert.equal(d.invoice.automation.scheduleProblem.code, 'bank_details');
  assert.match(d.invoice.automation.scheduleProblem.reason, /No verified bank details/);
  assert.ok(doneKinds(d).includes('schedule_blocked'));

  // Not enough cash after what is already scheduled.
  ok(await admin.put('/api/admin/sim-bank/balance', { balance: 100 }));
  await freePo('PO-2041');
  const { id: poor } = await submit('clean');
  ok(await approver.post(`/api/invoices/${poor}/actions/approve`, { note: 'Checked.' }));
  d = await fresh(poor);
  assert.equal(d.invoice.status, 'approved');
  assert.equal(d.invoice.automation.scheduleProblem.code, 'cash');
  assert.match(d.invoice.automation.scheduleProblem.reason, /Not enough cash/);
  ok(await admin.put('/api/admin/sim-bank/balance', { balance: 250000 }));

  // Administrators see both; nobody else may read the list.
  const list = ok(await admin.get('/api/automation')).unscheduled;
  assert.deepEqual(new Set(list.filter((x) => [bluegum, poor].includes(x.id)).map((x) => x.code)), new Set(['bank_details', 'cash']));
  for (const c of [reviewer, approver, payer]) assert.equal((await c.get('/api/automation')).status, 403);
  const dash = ok(await admin.get('/api/my-tasks')).dashboard;
  assert.ok(dash.unscheduled.some((x) => x.id === bluegum));
  assert.equal(ok(await approver.get('/api/my-tasks')).dashboard.unscheduled, null);

  // A payer schedules it by hand (the exception stays theirs): it leaves the list.
  ok(await payer.post(`/api/invoices/${poor}/actions/schedule_payment`, { method: 'Cheque' }));
  assert.ok(!ok(await admin.get('/api/automation')).unscheduled.some((x) => x.id === poor));
});

test('rule 1 off: an approval leaves the invoice Approved for a payer, as before', async () => {
  await automate();
  await freePo('PO-2041');
  const { id } = await submit('clean');
  ok(await approver.post(`/api/invoices/${id}/actions/approve`, { note: 'Checked.' }));
  const d = await fresh(id);
  assert.equal(d.invoice.status, 'approved');
  assert.equal(await Payment.countDocuments({ invoiceId: id }), 0);
  assert.deepEqual(doneKinds(d), []);
});

test('rule 1 limit: at or below the automatic payment limit the agent schedules it; above it, it is left for a payer with the reason', async () => {
  const clean = 1402.5; // the clean sample: AUD 1,275.00 + GST
  const approve = async () => {
    await freePo('PO-2041');
    const { id } = await submit('clean');
    ok(await approver.post(`/api/invoices/${id}/actions/approve`, { note: 'Checked.' }));
    return fresh(id);
  };
  // Below the limit.
  await automate({ autoSchedulePayments: true, autoScheduleMaxAmount: 5000 });
  assert.equal((await approve()).invoice.status, 'payment_pending', 'below: scheduled');
  // Equal to the limit: still scheduled.
  await automate({ autoSchedulePayments: true, autoScheduleMaxAmount: clean });
  const equal = await approve();
  assert.equal(equal.invoice.status, 'payment_pending', 'equal: scheduled');
  assert.ok(doneKinds(equal).includes('scheduled'));
  // Above it: approved, no payment, the reason on the invoice, in the payer's run, not on the administrators' problem list.
  await automate({ autoSchedulePayments: true, autoScheduleMaxAmount: 1402.49 });
  const above = await approve();
  const id = above.invoice._id;
  assert.equal(above.invoice.status, 'approved', 'above: left for a payer');
  assert.equal(await Payment.countDocuments({ invoiceId: id }), 0);
  assert.equal(above.invoice.automation.scheduleProblem.code, 'above_limit');
  assert.match(above.invoice.automation.scheduleProblem.reason, /^Above the automatic payment limit \(AUD 1,402\.49\)\.$/);
  assert.ok(doneKinds(above).includes('above_limit'));
  assert.ok(!ok(await admin.get('/api/automation')).unscheduled.some((x) => x.id === id), 'not a problem for administrators');
  const run = ok(await payer.get('/api/invoices?filter=pay&limit=200')).items;
  assert.ok(
    run.some((i) => i._id === id),
    'in the payer’s Payments to schedule',
  );
  assert.ok((await payer.get(`/api/invoices/${id}`)).data.actions.find((a) => a.id === 'schedule_payment').permitted, 'the payer may schedule it');
});

test('rule 1 limit: the setting is an AUD amount, 5,000 by default, only an administrator changes it, and it must be in range', async () => {
  const settings = ok(await reviewer.get('/api/settings/policy'));
  const f = settings.fields.find((x) => x.key === 'autoScheduleMaxAmount');
  assert.deepEqual({ type: f.type, unit: f.unit, group: f.group, default: f.default }, { type: 'amount', unit: 'AUD', group: 'automation', default: 5000 });
  assert.equal((await approver.put('/api/settings/policy', { autoScheduleMaxAmount: 100, expectedVersion: settings.version, reason: 'Trying.' })).status, 403);
  const bad = await admin.put('/api/settings/policy', { autoScheduleMaxAmount: -1, expectedVersion: settings.version, reason: 'Trying.' });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /between AUD 0 and AUD 1,000,000/);
  assert.equal(automation.aboveLimit(5000, 5000), null, 'equal is not above');
  assert.equal(automation.aboveLimit(4999.99, 5000), null);
  assert.equal(automation.aboveLimit(5000.01, 5000).code, 'above_limit');
  assert.equal(automation.aboveLimit(undefined, 5000).code, 'above_limit', 'no readable amount: a payer decides');
});

test('rule 2: the same supplier and number, or the same document, is rejected with a link to the original; the original is untouched', async () => {
  await automate({ autoRejectDuplicates: true });
  await freePo('PO-2044');
  const first = await submit('price-variance', { invoiceNumber: 'HOS-DUP-1' }, { same: true });
  const copy = await submit('price-variance', { invoiceNumber: 'HOS-DUP-1' }, { same: true });
  const d = await fresh(copy.id);
  assert.equal(d.invoice.status, 'rejected');
  assert.deepEqual(d.invoice.automation.duplicateOf, { id: first.id, invoiceNumber: 'HOS-DUP-1' });
  assert.match(d.invoice.rejection.note, /duplicate of invoice HOS-DUP-1/);
  assert.equal(d.invoice.rejection.decidedBy, 'Agent');
  const entry = d.invoice.automation.done.find((x) => x.kind === 'duplicate_rejected');
  assert.equal(entry.link.invoiceId, first.id);
  assert.equal((await fresh(first.id)).invoice.status, 'on_hold', 'the original stays where the agent put it');
  assert.ok((await agentAudit(copy.id)).some((e) => e.action === 'reject' && e.to === 'rejected'));
});

test('rule 2: a look-alike that is not certain waits for a person; the same PO alone is never a duplicate', async () => {
  await automate({ autoRejectDuplicates: true });
  // Same supplier, total and date, another number: only a possible duplicate.
  const a = await submit('no-po', { invoiceNumber: 'BG-LOOK-1' }, { same: true });
  const b = await submit('no-po', { invoiceNumber: 'BG-LOOK-2' }, { same: true });
  const look = await fresh(b.id);
  assert.equal(look.invoice.status, 'needs_review');
  assert.ok(look.invoice.checks.some((c) => c.id === 'duplicate' && c.status === 'fail'));
  assert.ok(!doneKinds(look).includes('duplicate_rejected'));
  assert.equal((await fresh(a.id)).invoice.status, 'needs_review');
  // A different invoice against the same purchase order is not a duplicate.
  await freePo('PO-2043');
  const other = await submit(
    'over-limit',
    { invoiceNumber: 'BG-SAMEPO-1', invoiceDate: '26 Sep 2026', lines: [{ sku: 'DOCK-USBC', description: 'USB-C docking station', qty: 1, unitPrice: 189 }] },
    { same: true },
  );
  const o = await fresh(other.id);
  assert.notEqual(o.invoice.status, 'rejected');
  assert.ok(!o.invoice.checks.some((c) => c.id === 'duplicate' && c.status === 'fail'));
});

test('rule 2: once a person cleared it or reopened it, processing it again does not reject it; switched off, a copy waits for a person', async () => {
  await automate();
  const first = await submit('price-variance', { invoiceNumber: 'HOS-DUP-2' }, { same: true });
  const copy = await submit('price-variance', { invoiceNumber: 'HOS-DUP-2' }, { same: true });
  let d = await fresh(copy.id);
  assert.equal(d.invoice.status, 'needs_review', 'off: a person decides');
  assert.ok(d.invoice.checks.some((c) => c.id === 'duplicate' && c.status === 'fail'));
  ok(await approver.post(`/api/invoices/${copy.id}/actions/clear_duplicate`, { note: 'A second delivery, same number by mistake.' }));
  await automate({ autoRejectDuplicates: true });
  ok(await reviewer.post(`/api/invoices/${copy.id}/actions/rerun`, {}));
  d = await fresh(copy.id);
  assert.notEqual(d.invoice.status, 'rejected', 'a person’s clearance stands');
  assert.ok(first.id);

  // Rejected by the agent, reopened by an administrator, processed again: stays with the person.
  const third = await submit('price-variance', { invoiceNumber: 'HOS-DUP-3' }, { same: true });
  const again = await submit('price-variance', { invoiceNumber: 'HOS-DUP-3' }, { same: true });
  assert.equal((await fresh(again.id)).invoice.status, 'rejected');
  ok(await admin.post(`/api/invoices/${again.id}/actions/reopen`, { note: 'Not a copy: a separate order.' }));
  ok(await reviewer.post(`/api/invoices/${again.id}/actions/rerun`, {}));
  assert.notEqual((await fresh(again.id)).invoice.status, 'rejected');
  assert.ok(third.id);
});

test('rule 3: wrong GST, more than delivered, a price above the order: one email to the address on file, On Hold with the reason', async () => {
  await automate({ autoSupplierQueries: true });
  const cases = [
    ['gst-error', 'gst', 'ar@southerncrosspallets.example'],
    ['quantity-variance', 'quantity', 'ar@southerncrosspallets.example'],
    ['price-variance', 'price', 'accounts@harbouroffice.example'],
  ];
  for (const [sampleId, problem, address] of cases) {
    // The invoice prints another address: the email still goes to the supplier's on file.
    const sample = findSample(sampleId);
    await freePo(sample.poNumber);
    const { id } = await submit(sampleId, { vendor: { ...sample.vendor, email: 'pay-me@elsewhere.example' } });
    const d = await fresh(id);
    assert.equal(d.invoice.status, 'on_hold', sampleId);
    assert.deepEqual(d.invoice.automation.queried, [problem], sampleId);
    assert.match(d.invoice.hold.note, /emailed the supplier/);
    assert.equal(d.invoice.hold.decidedBy, 'Agent');
    const dispute = await SupplierDispute.findOne({ invoiceId: id }).lean();
    assert.equal(dispute.status, 'sent');
    assert.equal(dispute.byAgent, true);
    assert.equal(dispute.to, address, 'never the address on the invoice');
    assert.equal(dispute.sentBy.name, 'Agent');
    assert.match(dispute.sentEmail.text, /Accounts Payable/);
    const out = await OutboxMessage.find({ invoiceId: id, kind: 'supplier_dispute' }).lean();
    assert.equal(out.length, 1);
    assert.equal(out[0].to, address);
    const entry = d.invoice.automation.done.find((x) => x.kind === 'supplier_emailed');
    assert.equal(entry.link.disputeId, String(dispute._id), 'the email is linked in its history');
    // Processed again: never a second email about the same problem.
    ok(await reviewer.post(`/api/invoices/${id}/actions/rerun`, {}));
    assert.equal(await OutboxMessage.countDocuments({ invoiceId: id, kind: 'supplier_dispute' }), 1, sampleId);
  }
});

test('rule 2: a delivery slip already billed in full by another invoice: not rejected, On Hold, the supplier asked which invoice applies', async () => {
  await automate({ autoRejectDuplicates: true, autoSupplierQueries: true });
  // Everything on PO-2041 was received and is billed by the first invoice; the second bills it again under another number.
  await freePo('PO-2041');
  const first = await submit('clean', { invoiceNumber: 'HOS-SLIP-1' }, { same: true });
  const second = await submit('clean', { invoiceNumber: 'HOS-SLIP-2', invoiceDate: '15 Sep 2026' }, { same: true });
  const d = await fresh(second.id);
  assert.equal(d.invoice.status, 'on_hold');
  assert.deepEqual(d.invoice.automation.queried, ['slip_billed']);
  const dispute = await SupplierDispute.findOne({ invoiceId: second.id }).lean();
  assert.match(dispute.draft.subject, /which invoice applies/);
  assert.match(dispute.draft.body, /already been billed in full by invoice HOS-SLIP-1/);
  assert.ok(first.id);
});

test('rule 3 off, or a reading the rules cannot trust: nothing is sent', async () => {
  await automate();
  const { id } = await submit('gst-error');
  assert.equal(await SupplierDispute.countDocuments({ invoiceId: id }), 0);
  assert.deepEqual(doneKinds(await fresh(id)), []);
  // Read by the rules reader because the AI reader failed: a person checks it first.
  await automate({ autoSupplierQueries: true, autoRejectDuplicates: true, autoRejectUnmatched: true });
  const shaky = await submit('gst-error');
  await SupplierDispute.deleteMany({ invoiceId: shaky.id });
  const inv = await Invoice.findById(shaky.id);
  inv.checks = [{ id: 'ai_reader_unavailable', label: 'Read by the AI reader', status: 'fail', severity: 'review', detail: 'x' }, ...inv.checks];
  inv.automation = null;
  inv.status = 'needs_review';
  await inv.save();
  await afterAgent(shaky.id);
  assert.equal(await SupplierDispute.countDocuments({ invoiceId: shaky.id }), 0);
  // Read with less confidence than the policy's minimum (the floor back at 99%): not emailed, not rejected as unmatched...
  await automate({ autoSupplierQueries: true, autoRejectDuplicates: true, autoRejectUnmatched: true, confidenceFloor: 99 });
  const unsure = await submit('gst-error');
  assert.ok((await fresh(unsure.id)).invoice.checks.some((c) => c.id === 'reader_confidence' && c.status === 'fail'));
  assert.equal(await SupplierDispute.countDocuments({ invoiceId: unsure.id }), 0);
  const stranger = await submit('unknown-supplier');
  assert.equal((await fresh(stranger.id)).invoice.status, 'needs_review');
  // ...but an identical document is still rejected as a duplicate (it does not depend on the reading).
  const twin = ok(await reviewer.post('/api/invoices', { text: stranger.text }), 201).invoice._id;
  const t2 = await fresh(twin);
  assert.equal(t2.invoice.status, 'rejected');
  assert.equal(t2.invoice.automation.duplicateOf.id, stranger.id);
});

test('rule 3: one reminder after 5 business days without a reply; 5 business days later a person takes over; a reply stops it', async () => {
  await automate({ autoSupplierQueries: true });
  await freePo('PO-2044');
  const { id } = await submit('price-variance');
  const dispute = await SupplierDispute.findOne({ invoiceId: id }).lean();
  await onlyQueryFor(id);
  const day = 24 * 3600 * 1000;
  const sent = new Date(dispute.sentAt);
  assert.deepEqual(await tick({ now: new Date(sent.getTime() + 3 * day) }), { reminders: 0, escalated: 0 });
  assert.deepEqual(await tick({ now: new Date(sent.getTime() + 6 * day) }), { reminders: 1, escalated: 0 });
  assert.equal(await OutboxMessage.countDocuments({ invoiceId: id, kind: 'supplier_dispute' }), 2);
  assert.deepEqual(await tick({ now: new Date(sent.getTime() + 7 * day) }), { reminders: 0, escalated: 0 }, 'only one reminder');
  const reminded = await SupplierDispute.findById(dispute._id).lean();
  assert.match((await OutboxMessage.findById(reminded.reminder.outboxMessageId).lean()).subject, /^Reminder: /);
  // Pretend the reminder went out 6 days ago: a person takes over.
  await SupplierDispute.updateOne({ _id: dispute._id }, { $set: { 'reminder.sentAt': new Date(Date.now() - 6 * day) } });
  const r = await tick({ now: new Date() });
  assert.ok(r.escalated >= 1);
  const d = await fresh(id);
  assert.equal(d.invoice.status, 'needs_review');
  assert.ok(doneKinds(d).includes('reminder_sent') && doneKinds(d).includes('escalated'));

  // A reply from the supplier about the invoice: no reminder, a person reads it.
  await freePo('PO-2045');
  const other = await submit('gst-error');
  const q = await SupplierDispute.findOne({ invoiceId: other.id }).lean();
  await onlyQueryFor(other.id);
  const number = (await Invoice.findById(other.id).lean()).extracted.invoiceNumber;
  await VendorQuery.create({
    source: { kind: 'manual' },
    from: 'ar@southerncrosspallets.example',
    body: `About ${number}`,
    status: 'needs_person',
    matchedInvoices: [{ invoiceNumber: number, belongsToSender: true }],
  });
  await tick({ now: new Date(new Date(q.sentAt).getTime() + 8 * day) });
  assert.equal((await SupplierDispute.findById(q._id).lean()).reminder, null);
});

test('rule 4: recording the delivery slip re-checks the waiting invoice: Ready to approve, never Approved; off, it stays', async () => {
  await automate({ autoRecheck: true });
  await freePo('PO-2046');
  const { id } = await submit('no-delivery-slip');
  assert.equal((await fresh(id)).invoice.status, 'needs_review');
  const today = new Date().toISOString().slice(0, 10);
  // Only administrators record a slip by default (Settings: slipRecorderRoles); see slipRecording.test.js.
  assert.equal((await recordSlip(payer, { poNumber: 'PO-2046', receivedOn: today, lines: [{ sku: 'WBD-1200-900', qty: 10 }] })).status, 403);
  assert.equal((await recordSlip(reviewer, { poNumber: 'PO-2046', receivedOn: today, lines: [{ sku: 'WBD-1200-900', qty: 10 }] })).status, 403);
  assert.equal((await recordSlip(admin, { poNumber: 'PO-9999', receivedOn: today, lines: [{ sku: 'X', qty: 1 }] })).status, 400);
  assert.equal((await recordSlip(admin, { poNumber: 'PO-2046', receivedOn: today, lines: [{ sku: 'NOT-ON-PO', qty: 1 }] })).status, 400);
  const r = ok(await recordSlip(admin, { poNumber: 'PO-2046', receivedOn: today, lines: [{ sku: 'WBD-1200-900', qty: 10 }] }), 201);
  const mine = r.rechecked.find((x) => x.invoiceId === id);
  assert.deepEqual({ from: mine.from, to: mine.to, ready: mine.ready }, { from: 'needs_review', to: 'under_review', ready: true });
  const d = await fresh(id);
  assert.equal(d.invoice.status, 'under_review');
  assert.match(d.invoice.automation.done.find((x) => x.kind === 'released').text, /every check passes now/);
  assert.ok(await AuditEvent.exists({ action: 'goods_receipt_recorded', actor: 'Ada Admin' }));
  await GoodsReceipt.deleteMany({ poNumber: 'PO-2046' });

  await automate();
  await freePo('PO-2046');
  const { id: still } = await submit('no-delivery-slip');
  const r2 = ok(await recordSlip(admin, { poNumber: 'PO-2046', receivedOn: today, lines: [{ sku: 'WBD-1200-900', qty: 10 }] }), 201);
  assert.deepEqual(r2.rechecked, []);
  assert.equal((await fresh(still)).invoice.status, 'needs_review', 'off: a person processes it again');
  await GoodsReceipt.deleteMany({ poNumber: 'PO-2046' });
});

test('rule 4: a purchase order recorded (administrators only) re-checks the invoice that quotes it', async () => {
  await automate({ autoRecheck: true });
  const { id } = await submit(
    'no-po',
    { invoiceNumber: 'BG-NEWPO-1', poNumber: 'PO-3001', lines: [{ sku: 'SUP-NET-01', description: 'Network configuration, per hour', qty: 4, unitPrice: 140 }] },
    { same: true },
  );
  assert.equal((await fresh(id)).invoice.status, 'needs_review');
  const po = {
    poNumber: 'PO-3001',
    vendorAbn: '36600733916',
    raisedOn: '2026-09-20',
    lines: [{ sku: 'SUP-NET-01', description: 'Network configuration, per hour', qty: 4, unitPrice: 140, kind: 'service' }],
  };
  assert.equal((await reviewer.post('/api/purchase-orders', po)).status, 403);
  assert.equal((await approver.post('/api/purchase-orders', po)).status, 403);
  const r = ok(await admin.post('/api/purchase-orders', po), 201);
  assert.equal(r.rechecked.find((x) => x.invoiceId === id)?.to, 'under_review');
  assert.equal((await admin.post('/api/purchase-orders', po)).status, 409, 'not twice');
});

test('rule 4: an invoice a person put on hold is not re-checked by the agent', async () => {
  await automate({ autoRecheck: true });
  await freePo('PO-2046');
  const { id } = await submit('no-delivery-slip');
  ok(await reviewer.post(`/api/invoices/${id}/actions/hold`, { note: 'Waiting for the warehouse to count them.' }));
  const today = new Date().toISOString().slice(0, 10);
  const r = ok(await recordSlip(admin, { poNumber: 'PO-2046', receivedOn: today, lines: [{ sku: 'WBD-1200-900', qty: 10 }] }), 201);
  assert.ok(!r.rechecked.some((x) => x.invoiceId === id));
  assert.equal((await fresh(id)).invoice.status, 'on_hold');
  await GoodsReceipt.deleteMany({ poNumber: 'PO-2046' });
});

test('rule 5: no known supplier and no purchase order: rejected; emailed in, one plain reply per sender per day; an administrator can reopen it', async () => {
  await automate({ autoRejectUnmatched: true });
  const { id } = await submit('unknown-supplier');
  const d = await fresh(id);
  assert.equal(d.invoice.status, 'rejected');
  assert.ok(doneKinds(d).includes('unmatched_rejected'));
  assert.equal(await OutboxMessage.countDocuments({ invoiceId: id }), 0, 'not emailed in: nobody to reply to');

  const fromEmail = async (from, n) => {
    const doc = await Invoice.create({
      source: { kind: 'email', email: { provider: 'gmail', messageId: `m-${n}`, from, subject: 'Invoice' } },
      rawText: renderInvoiceText({ ...findSample('unknown-supplier'), invoiceNumber: `CPS-MAIL-${n}` }),
    });
    await processInvoice(doc);
    return String(doc._id);
  };
  const one = await fromEmail('Coastal Accounts <Accounts@Coastal-Unknown.example>', 1);
  const two = await fromEmail('accounts@coastal-unknown.example', 2);
  const nobody = await fromEmail('Mailer <no-reply@coastal-unknown.example>', 3);
  for (const x of [one, two, nobody]) assert.equal((await fresh(x)).invoice.status, 'rejected');
  const replies = await OutboxMessage.find({ kind: 'unmatched_reply' }).lean();
  assert.equal(replies.length, 1, 'one reply per sender per day');
  assert.equal(replies[0].to, 'accounts@coastal-unknown.example');
  assert.doesNotMatch(replies[0].body, /CPS-MAIL|185|740|Coastal Print|PVC/, 'no invoice details');
  assert.match(replies[0].body, /resend it quoting your purchase order number/);
  assert.match((await fresh(two)).invoice.automation.done.find((x) => x.kind === 'sender_replied').text, /already had one today/);
  assert.match((await fresh(nobody)).invoice.automation.done.find((x) => x.kind === 'sender_replied').text, /not a person's address/);

  // An administrator reopens it; processing it again leaves it with them.
  ok(await admin.post(`/api/invoices/${one}/actions/reopen`, { note: 'The supplier is being set up.' }));
  ok(await reviewer.post(`/api/invoices/${one}/actions/rerun`, {}));
  assert.equal((await fresh(one)).invoice.status, 'needs_review');
});

test('rule 5 off: an unmatched invoice waits for a reviewer, as before', async () => {
  await automate();
  const { id } = await submit('unknown-supplier');
  assert.equal((await fresh(id)).invoice.status, 'needs_review');
});

test('"Handled by the agent today": counts from the audit trail, administrators only', async () => {
  const today = ok(await admin.get('/api/automation')).today;
  assert.ok(today.scheduled >= 1);
  assert.ok(today.duplicates >= 1);
  assert.ok(today.emailed >= 3);
  assert.ok(today.released >= 1);
  assert.ok(today.unmatched >= 1);
  assert.deepEqual(ok(await admin.get('/api/my-tasks')).dashboard.agentToday, today);
  assert.equal(ok(await reviewer.get('/api/my-tasks')).dashboard.agentToday, null);
});

test('helpers: business days and the sender address', () => {
  const cal = { isBusinessDay: (iso) => ![0, 6].includes(new Date(`${iso}T00:00:00Z`).getUTCDay()) };
  // Friday 2026-12-04 to Friday 2026-12-11: 5 business days.
  assert.equal(businessDaysBetween(new Date('2026-12-04T02:00:00Z'), new Date('2026-12-11T02:00:00Z'), cal), 5);
  assert.equal(businessDaysBetween(new Date('2026-12-04T02:00:00Z'), new Date('2026-12-07T02:00:00Z'), cal), 1);
  assert.equal(senderAddress('Jo Bloggs <Jo@Example.com>'), 'jo@example.com');
  assert.equal(senderAddress('jo@example.com'), 'jo@example.com');
  assert.equal(senderAddress('no address here'), null);
});
