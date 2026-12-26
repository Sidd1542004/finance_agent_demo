// Recording a delivery slip (goods receipt) or a purchase order that arrived
// after the invoice, so the agent can check the waiting invoices again
// (services/automation.js recheckFor, the autoRecheck switch). Until now both
// only came from the sample data; on a real system they come from the
// accounting system, and this is where it (or a person) records them.
//
//   recordGoodsReceipt   the roles in Settings (slipRecorderRoles; administrators by
//                        default, and always): the quantities received on an existing
//                        purchase order, per item code on that order, with the slip itself
//                        attached (PDF, JPG or PNG). The invoice shows who recorded it, when,
//                        and the file.
//   recordPurchaseOrder  administrators only: a new purchase order for a known supplier
//                        (it decides what can be paid, so it is not a reviewer's to add)
//
// Neither approves anything: a re-checked invoice whose checks all pass becomes Ready to
// approve, and an approver still approves it. Both are in the audit trail.

import { createHash } from 'node:crypto';
import { PurchaseOrder, GoodsReceipt, GoodsReceiptFile, Vendor } from '../models/index.js';
import { config } from '../config.js';
import { maySlipRecord } from './policySettings.js';
import { sniffContentType, MAX_DOCUMENT_BYTES } from './invoiceDocuments.js';
import { normaliseAbn } from '../agent/finance/rules.js';
import { skuKey } from '../agent/finance/matching.js';
import { HttpError, recordAudit } from './runs.js';
import { requireActor } from './actor.js';
import { recheckFor } from './automation.js';

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const text = (v, max) =>
  String(v ?? '')
    .trim()
    .slice(0, max);
const qtyOk = (n) => Number.isFinite(n) && n > 0 && n <= 1e6;

export const SLIP_TYPES = ['application/pdf', 'image/png', 'image/jpeg'];

/** The attached slip as { data, contentType, filename, size, sha256 }, or an HttpError: PDF, PNG or JPEG by its bytes, at most 4 MB. */
function slipFile(file) {
  const data = file?.buffer;
  if (!data?.length) throw new HttpError(400, 'Attach the delivery slip (a PDF, JPG or PNG of it).');
  if (data.length > MAX_DOCUMENT_BYTES) throw new HttpError(400, 'The delivery slip file is larger than 4 MB.');
  const contentType = sniffContentType(data);
  if (!SLIP_TYPES.includes(contentType)) throw new HttpError(400, 'The delivery slip must be a PDF, JPG or PNG file.');
  const ext = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg' }[contentType];
  const filename =
    String(file.originalname || '')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 200) || `delivery-slip.${ext}`;
  return { data, contentType, filename, size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
}

/** Lines from a JSON body (an array) or a multipart form (a JSON string). */
const linesOf = (lines) => {
  if (Array.isArray(lines)) return lines;
  if (typeof lines !== 'string') return [];
  try {
    const parsed = JSON.parse(lines);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    throw new HttpError(400, 'Send the lines as a list of { sku, qty }.');
  }
};

/**
 * POST /api/goods-receipts (multipart): file (the slip), poNumber, receivedOn, lines [{ sku, qty }].
 * Returns the receipt and what was re-checked.
 */
export async function recordGoodsReceipt(body = {}, actor, { file = null } = {}) {
  requireActor(actor);
  if (!maySlipRecord(actor)) {
    const who = (config.policy.slipRecorderRoles || ['admin']).join(' or ');
    throw new HttpError(403, `Recording a delivery slip needs the ${who} role (Settings).`);
  }
  const poNumber = text(body.poNumber, 40).toUpperCase();
  const po = poNumber ? await PurchaseOrder.findOne({ poNumber }).lean() : null;
  if (!po) throw new HttpError(400, poNumber ? `Purchase order ${poNumber} does not exist.` : 'Choose the purchase order the delivery was for.');
  const receivedOn = text(body.receivedOn, 10);
  if (!ISO.test(receivedOn) || Number.isNaN(Date.parse(`${receivedOn}T00:00:00Z`))) throw new HttpError(400, 'Enter the date the goods were received (YYYY-MM-DD).');
  if (receivedOn > new Date().toISOString().slice(0, 10)) throw new HttpError(400, 'The delivery date cannot be in the future.');
  const onPo = new Map(po.lines.map((l) => [skuKey(l.sku), l]));
  const lines = [];
  for (const raw of linesOf(body.lines).slice(0, 100)) {
    const qty = Number(raw?.qty);
    if (raw?.qty === '' || raw?.qty === null || raw?.qty === undefined || qty === 0) continue; // nothing received of this item
    const line = onPo.get(skuKey(raw?.sku));
    if (!line) throw new HttpError(400, `${text(raw?.sku, 40) || 'An item'} is not on purchase order ${poNumber}.`);
    if (!qtyOk(qty)) throw new HttpError(400, `Enter the quantity received of ${line.sku} as a positive number.`);
    lines.push({ sku: line.sku, qty });
  }
  if (!lines.length) throw new HttpError(400, 'Enter the quantity received of at least one item.');
  const slip = slipFile(file);
  const recordedBy = { id: String(actor.id), name: actor.name };
  const recordedAt = new Date();
  const meta = { filename: slip.filename, contentType: slip.contentType, size: slip.size, sha256: slip.sha256 };
  const receipt = (await GoodsReceipt.create({ poNumber, receivedOn, lines, source: 'app', recordedBy, recordedAt, file: meta })).toObject();
  try {
    await GoodsReceiptFile.create({ receiptId: receipt._id, ...meta, data: slip.data });
  } catch (err) {
    await GoodsReceipt.deleteOne({ _id: receipt._id }); // no receipt without its slip
    throw err;
  }
  await recordAudit({
    subjectKind: 'system',
    subjectId: `goods-receipt:${receipt._id}`,
    actor: actor.name,
    actorId: actor.id,
    action: 'goods_receipt_recorded',
    detail: `Delivery slip for ${poNumber} received ${receivedOn}: ${lines.map((l) => `${l.qty} x ${l.sku}`).join(', ')}. Slip attached: ${slip.filename} (${slip.contentType}, ${slip.size} bytes).`,
  });
  const rechecked = await recheckFor(poNumber, 'A delivery slip');
  return {
    receipt: { id: String(receipt._id), poNumber, receivedOn, lines, recordedBy, recordedAt, file: { filename: meta.filename, contentType: meta.contentType, size: meta.size } },
    rechecked,
  };
}

/** POST /api/purchase-orders: { poNumber, vendorAbn, raisedOn, lines: [{ sku, description, qty, unitPrice, kind }] }. Administrators. */
export async function recordPurchaseOrder(body = {}, actor) {
  requireActor(actor, 'admin');
  const poNumber = text(body.poNumber, 40).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{1,39}$/.test(poNumber)) throw new HttpError(400, 'Enter the purchase order number (letters, digits and dashes).');
  if (await PurchaseOrder.exists({ poNumber })) throw new HttpError(409, `Purchase order ${poNumber} already exists.`);
  const abn = normaliseAbn(body.vendorAbn || '');
  const vendor = abn ? await Vendor.findOne({ abn }).lean() : null;
  if (!vendor) throw new HttpError(400, 'Choose a supplier on file: a purchase order is only raised with a known supplier.');
  const raisedOn = text(body.raisedOn, 10);
  if (!ISO.test(raisedOn) || Number.isNaN(Date.parse(`${raisedOn}T00:00:00Z`))) throw new HttpError(400, 'Enter the date the purchase order was raised (YYYY-MM-DD).');
  const lines = [];
  const seen = new Set();
  for (const raw of Array.isArray(body.lines) ? body.lines.slice(0, 100) : []) {
    const sku = text(raw?.sku, 40);
    const qty = Number(raw?.qty);
    const unitPrice = Number(raw?.unitPrice);
    if (!sku) throw new HttpError(400, 'Every line needs an item code.');
    if (seen.has(skuKey(sku))) throw new HttpError(400, `${sku} is on the order twice.`);
    seen.add(skuKey(sku));
    if (!qtyOk(qty)) throw new HttpError(400, `Enter the quantity ordered of ${sku} as a positive number.`);
    if (!Number.isFinite(unitPrice) || unitPrice < 0 || unitPrice > 1e7) throw new HttpError(400, `Enter the unit price of ${sku}.`);
    lines.push({
      sku,
      description: text(raw?.description, 200) || sku,
      qty,
      unitPrice: Math.round(unitPrice * 100) / 100,
      ...(raw?.kind === 'service' ? { kind: 'service' } : { kind: 'goods' }),
    });
  }
  if (!lines.length) throw new HttpError(400, 'Add at least one line to the purchase order.');
  const po = (await PurchaseOrder.create({ poNumber, vendorAbn: vendor.abn, vendorName: vendor.name, raisedOn, lines })).toObject();
  await recordAudit({
    subjectKind: 'system',
    subjectId: `purchase-order:${poNumber}`,
    actor: actor.name,
    actorId: actor.id,
    action: 'purchase_order_recorded',
    detail: `Purchase order ${poNumber} for ${vendor.name}, raised ${raisedOn}: ${lines.length} line${lines.length === 1 ? '' : 's'}.`,
  });
  const rechecked = await recheckFor(poNumber, 'A purchase order');
  return { purchaseOrder: { id: String(po._id), poNumber, vendorName: vendor.name, raisedOn, lines }, rechecked };
}
