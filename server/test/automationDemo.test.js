// Load demo month with the agent's automations: every one on, every one off, and with a reading
// the agent cannot trust. "Last month" (the loader's approvals, Cheque payments and rejection) is
// a person's history and is never automated; the agent's own checks on each invoice are.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../test-support/app.js';

const t = await startApp({ SIM_BANK_DELAY_SECONDS: '0', SEGREGATE_DUTIES: 'true' });
test.after(t.stop);
const { Invoice, SupplierDispute, OutboxMessage, Payment } = await import('../src/models/index.js');
const admin = await t.signIn('admin');
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.data));
  return res.data;
};
const SWITCHES = ['autoSchedulePayments', 'autoRejectDuplicates', 'autoSupplierQueries', 'autoRecheck', 'autoRejectUnmatched'];
async function settings(values) {
  const cur = ok(await admin.get('/api/settings/policy'));
  const changed = Object.fromEntries(Object.entries(values).filter(([k, v]) => cur.fields.find((f) => f.key === k)?.value !== v));
  if (Object.keys(changed).length) ok(await admin.put('/api/settings/policy', { ...changed, expectedVersion: cur.version, reason: 'Demo month test.' }));
}
async function load() {
  ok(await admin.post('/api/demo/load', {}));
  const rows = await Invoice.find().sort({ createdAt: 1 }).lean();
  return rows.map((i) => ({ n: i.extracted?.invoiceNumber, status: i.status, done: (i.automation?.done || []).map((d) => d.kind) }));
}
const by = (rows) => rows.map((r) => `${r.n} ${r.status}${r.done.length ? ` [${r.done.join(',')}]` : ''}`);

test('every automation on, read with a good reading (as by the AI reader): the agent rejects the copy and the unmatched invoice, emails three suppliers', async () => {
  await settings({ ...Object.fromEntries(SWITCHES.map((k) => [k, true])), confidenceFloor: 85 });
  const rows = await load();
  assert.deepEqual(by(rows), [
    'HOS-10482 payment_pending',
    'SCP-7731 payment_pending [supplier_emailed]',
    'HOS-10517 on_hold [supplier_emailed]',
    'SCP-7790 rejected [supplier_emailed]',
    'BG-2026-0914 under_review',
    'CPS-0388 rejected [unmatched_rejected]',
    'BG-2026-0951 needs_review',
    'HOS-10560 needs_review',
    'BG-2026-0977 under_review',
    'HOS-10482 rejected [duplicate_rejected]',
  ]);
  const disputes = await SupplierDispute.find().sort({ createdAt: 1 }).lean();
  assert.deepEqual(
    disputes.map((d) => [d.invoiceNumber, d.status, d.to, d.problems]),
    [
      ['SCP-7731', 'sent', 'ar@southerncrosspallets.example', ['quantity']],
      ['HOS-10517', 'sent', 'accounts@harbouroffice.example', ['price']],
      ['SCP-7790', 'sent', 'ar@southerncrosspallets.example', ['gst']],
    ],
  );
  // Outside production nothing reaches a supplier: the simulated outbox.
  assert.ok((await OutboxMessage.find({ kind: 'supplier_dispute' }).lean()).every((m) => m.delivery.mode === 'simulated_outbox' && m.delivery.deliveredTo === null));
  // Last month's payments are the people's Cheques, as before: nothing scheduled by the agent.
  assert.deepEqual((await Payment.find().lean()).map((p) => [p.method, p.scheduledBy]).sort(), [
    ['Cheque', 'Sam K (demo)'],
    ['Cheque', 'Sam K (demo)'],
  ]);
  // The agent's work during the load is dated inside the demo month, not today.
  assert.deepEqual(ok(await admin.get('/api/automation')).today, {
    date: ok(await admin.get('/api/automation')).today.date,
    scheduled: 0,
    duplicates: 0,
    emailed: 0,
    released: 0,
    unmatched: 0,
  });
});

test('every automation off: the demo month is what it always was', async () => {
  await settings({ ...Object.fromEntries(SWITCHES.map((k) => [k, false])), confidenceFloor: 85 });
  const rows = await load();
  assert.deepEqual(by(rows), [
    'HOS-10482 payment_pending',
    'SCP-7731 payment_pending',
    'HOS-10517 on_hold',
    'SCP-7790 rejected',
    'BG-2026-0914 under_review',
    'CPS-0388 needs_review',
    'BG-2026-0951 needs_review',
    'HOS-10560 needs_review',
    'BG-2026-0977 under_review',
    'HOS-10482 needs_review',
  ]);
  assert.equal(await SupplierDispute.countDocuments(), 0);
});

test('every automation on, but read below the confidence minimum (the rules reader, at 99%): only the identical copy is rejected', async () => {
  await settings({ ...Object.fromEntries(SWITCHES.map((k) => [k, true])), confidenceFloor: 99 });
  const rows = await load();
  assert.deepEqual(
    rows.filter((r) => r.done.length).map((r) => `${r.n} ${r.status} ${r.done}`),
    ['HOS-10482 rejected duplicate_rejected'],
  );
  assert.equal(await SupplierDispute.countDocuments(), 0);
});
