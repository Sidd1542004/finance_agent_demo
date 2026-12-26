// Recording a delivery slip in the app (services/receipts.js): who may (Settings,
// slipRecorderRoles: administrators by default), that the slip itself must be attached
// (PDF, JPG or PNG by its bytes), and that the invoice then shows who recorded it, when,
// with the file, for every role that opens the invoice (the approver's review included).
// A receipt imported from the accounting system (the sample data) stays the generated PDF.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../test-support/app.js';

const t = await startApp({ SIM_BANK_DELAY_SECONDS: '0' });
test.after(t.stop);

const { Invoice, GoodsReceipt, GoodsReceiptFile, AuditEvent } = await import('../src/models/index.js');
const { renderInvoiceText, findSample } = await import('../src/seed/data.js');

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.data));
  return res.data;
};
const admin = await t.signIn('admin');
const reviewer = await t.signIn('reviewer');
const approver = await t.signIn('approver');
const payer = await t.signIn('payer');

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const HTML = Buffer.from('<html><script>alert(1)</script></html>');
const today = new Date().toISOString().slice(0, 10);
const LINE = { poNumber: 'PO-2046', receivedOn: today, lines: [{ sku: 'WBD-1200-900', qty: 10 }] };

async function recordSlip(c, body, file = { buffer: PDF, name: 'slip.pdf', type: 'application/pdf' }) {
  const form = new FormData();
  form.append('poNumber', body.poNumber);
  form.append('receivedOn', body.receivedOn);
  form.append('lines', JSON.stringify(body.lines));
  if (file) form.append('file', new Blob([file.buffer], { type: file.type }), file.name);
  const res = await fetch(`${t.base}/api/goods-receipts`, { method: 'POST', headers: { cookie: c.cookie, 'X-FOA-Request': '1' }, body: form });
  return { status: res.status, data: await res.json() };
}
async function setPolicy(values) {
  const current = ok(await admin.get('/api/settings/policy'));
  return admin.put('/api/settings/policy', { ...values, expectedVersion: current.version, reason: 'Testing who records delivery slips.' });
}
let serial = 0;
/** HOS-10560 (goods on PO-2046, no delivery slip yet), with its own number. */
async function waitingInvoice() {
  serial += 1;
  await Invoice.updateMany({ matchedPo: 'PO-2046' }, { $set: { status: 'cancelled' } });
  await GoodsReceipt.deleteMany({ poNumber: 'PO-2046' });
  const sample = findSample('no-delivery-slip');
  const text = renderInvoiceText({ ...sample, invoiceNumber: `${sample.invoiceNumber}-S${serial}`, invoiceDate: `${serial} Sep 2026` });
  return ok(await reviewer.post('/api/invoices', { text }), 201).invoice._id;
}
const slipDoc = (detail) => detail.documents.find((d) => d.kind === 'delivery_slip');

ok(await setPolicy({ confidenceFloor: 85 })); // pasted text is read at 90%

test('by default only administrators may record a slip; the invoice says who may', async () => {
  const id = await waitingInvoice();
  for (const [c, may] of [
    [reviewer, false],
    [approver, false],
    [payer, false],
    [admin, true],
  ])
    assert.equal(ok(await c.get(`/api/invoices/${id}`)).mayRecordSlip, may);
  const settings = ok(await reviewer.get('/api/settings/policy'));
  const f = settings.fields.find((x) => x.key === 'slipRecorderRoles');
  assert.deepEqual(
    { type: f.type, value: f.value, default: f.default, options: f.options },
    { type: 'roles', value: ['admin'], default: ['admin'], options: ['reviewer', 'approver', 'payer', 'admin'] },
  );
  for (const c of [reviewer, approver, payer]) {
    const res = await recordSlip(c, LINE);
    assert.equal(res.status, 403);
    assert.match(res.data.error, /needs the admin role/);
  }
  assert.equal(await GoodsReceipt.countDocuments({ poNumber: 'PO-2046' }), 0, 'nothing recorded');
  ok(await recordSlip(admin, LINE), 201);
});

test('the slip must be attached: none, HTML or a file over 4 MB is refused and nothing is recorded', async () => {
  await waitingInvoice();
  const files = await GoodsReceiptFile.countDocuments({});
  let res = await recordSlip(admin, LINE, null);
  assert.equal(res.status, 400);
  assert.match(res.data.error, /Attach the delivery slip/);
  res = await recordSlip(admin, LINE, { buffer: HTML, name: 'slip.pdf', type: 'application/pdf' });
  assert.equal(res.status, 400, 'the bytes decide, not the name or the type sent');
  assert.match(res.data.error, /PDF, JPG or PNG/);
  res = await recordSlip(admin, LINE, { buffer: Buffer.concat([PDF, Buffer.alloc(4 * 1024 * 1024)]), name: 'big.pdf', type: 'application/pdf' });
  assert.ok([400, 413].includes(res.status), `too large: ${res.status}`);
  assert.equal(await GoodsReceipt.countDocuments({ poNumber: 'PO-2046' }), 0);
  assert.equal(await GoodsReceiptFile.countDocuments({}), files, 'no file kept');
});

test('recorded in the app: the invoice shows "recorded by", when, and the attached file, for the approver too', async () => {
  const id = await waitingInvoice();
  const r = ok(await recordSlip(admin, LINE, { buffer: PNG, name: 'slip-photo.png', type: 'image/png' }), 201);
  assert.equal(r.receipt.recordedBy.name, 'Ada Admin');
  assert.equal(r.receipt.file.contentType, 'image/png');
  const stored = await GoodsReceipt.findById(r.receipt.id).lean();
  assert.deepEqual({ source: stored.source, by: stored.recordedBy.name, type: stored.file.contentType }, { source: 'app', by: 'Ada Admin', type: 'image/png' });
  for (const c of [approver, reviewer]) {
    const doc = slipDoc(ok(await c.get(`/api/invoices/${id}`)));
    assert.deepEqual(
      { available: doc.available, source: doc.source, by: doc.recordedBy, file: doc.filename, type: doc.contentType },
      { available: true, source: 'recorded', by: 'Ada Admin', file: 'slip-photo.png', type: 'image/png' },
    );
    assert.ok(Date.parse(doc.recordedAt) <= Date.now());
  }
  const res = await fetch(`${t.base}/api/invoices/${id}/documents/delivery_slip`, { headers: { cookie: approver.cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(PNG), 'the file as it was attached');
  const audit = await AuditEvent.findOne({ action: 'goods_receipt_recorded', actor: 'Ada Admin' }).sort({ at: -1 }).lean();
  assert.match(audit.detail, /Slip attached: slip-photo\.png \(image\/png/);
});

test('imported from the accounting system (the sample data): the generated slip, with no "recorded by"', async () => {
  const id = await waitingInvoice();
  await GoodsReceipt.create({ poNumber: 'PO-2046', receivedOn: today, lines: [{ sku: 'WBD-1200-900', qty: 10 }] });
  const doc = slipDoc(ok(await approver.get(`/api/invoices/${id}`)));
  assert.equal(doc.source, 'generated');
  assert.equal(doc.recordedBy, undefined);
  const res = await fetch(`${t.base}/api/invoices/${id}/documents/delivery_slip`, { headers: { cookie: approver.cookie } });
  assert.equal(res.headers.get('content-type'), 'application/pdf');
});

test('an administrator lets reviewers record slips (audited); the others still may not; the list is checked', async () => {
  ok(await setPolicy({ slipRecorderRoles: ['reviewer', 'admin'] }));
  const entry = await AuditEvent.findOne({ action: 'policy_changed', detail: /Who may record a delivery slip in the app: admin -> reviewer, admin/ }).lean();
  assert.ok(entry, 'the change is audited with the old and new roles');
  const id = await waitingInvoice();
  assert.equal(ok(await reviewer.get(`/api/invoices/${id}`)).mayRecordSlip, true);
  assert.equal(ok(await payer.get(`/api/invoices/${id}`)).mayRecordSlip, false);
  assert.equal((await recordSlip(payer, LINE)).status, 403);
  const r = ok(await recordSlip(reviewer, LINE), 201);
  assert.equal(r.receipt.recordedBy.name, 'Rita Reviewer');
  assert.equal(slipDoc(ok(await approver.get(`/api/invoices/${id}`))).recordedBy, 'Rita Reviewer');

  assert.equal((await setPolicy({ slipRecorderRoles: [] })).status, 400, 'at least one role');
  assert.equal((await setPolicy({ slipRecorderRoles: ['owner'] })).status, 400, 'known roles only');
  assert.equal((await reviewer.put('/api/settings/policy', { slipRecorderRoles: ['reviewer'], expectedVersion: 1, reason: 'Trying.' })).status, 403);
  ok(await setPolicy({ slipRecorderRoles: ['admin'] }));
  assert.equal((await recordSlip(reviewer, LINE)).status, 403, 'back to administrators only');
});
