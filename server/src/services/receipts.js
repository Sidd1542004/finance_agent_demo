// Recording a delivery slip (goods receipt) or a purchase order that arrived
// after the invoice, so the agent can check the waiting invoices again
// (services/automation.js recheckFor, the autoRecheck switch). Until now both
// only came from the sample data; on a real system they come from the
// accounting system, and this is where it (or a person) records them.
//
//   recordGoodsReceipt   reviewers and administrators: the quantities received on an
//                        existing purchase order, per item code on that order
//   recordPurchaseOrder  administrators only: a new purchase order for a known supplier
//                        (it decides what can be paid, so it is not a reviewer's to add)
//
// Neither approves anything: a re-checked invoice whose checks all pass becomes Ready to
// approve, and an approver still approves it. Both are in the audit trail.

import { PurchaseOrder, GoodsReceipt, Vendor } from '../models/index.js';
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

/** POST /api/goods-receipts: { poNumber, receivedOn, lines: [{ sku, qty }] }. Returns the receipt and what was re-checked. */
export async function recordGoodsReceipt(body = {}, actor) {
  requireActor(actor, 'reviewer');
  const poNumber = text(body.poNumber, 40).toUpperCase();
  const po = poNumber ? await PurchaseOrder.findOne({ poNumber }).lean() : null;
  if (!po) throw new HttpError(400, poNumber ? `Purchase order ${poNumber} does not exist.` : 'Choose the purchase order the delivery was for.');
  const receivedOn = text(body.receivedOn, 10);
  if (!ISO.test(receivedOn) || Number.isNaN(Date.parse(`${receivedOn}T00:00:00Z`))) throw new HttpError(400, 'Enter the date the goods were received (YYYY-MM-DD).');
  if (receivedOn > new Date().toISOString().slice(0, 10)) throw new HttpError(400, 'The delivery date cannot be in the future.');
  const onPo = new Map(po.lines.map((l) => [skuKey(l.sku), l]));
  const lines = [];
  for (const raw of Array.isArray(body.lines) ? body.lines.slice(0, 100) : []) {
    const qty = Number(raw?.qty);
    if (raw?.qty === '' || raw?.qty === null || raw?.qty === undefined || qty === 0) continue; // nothing received of this item
    const line = onPo.get(skuKey(raw?.sku));
    if (!line) throw new HttpError(400, `${text(raw?.sku, 40) || 'An item'} is not on purchase order ${poNumber}.`);
    if (!qtyOk(qty)) throw new HttpError(400, `Enter the quantity received of ${line.sku} as a positive number.`);
    lines.push({ sku: line.sku, qty });
  }
  if (!lines.length) throw new HttpError(400, 'Enter the quantity received of at least one item.');
  const receipt = (await GoodsReceipt.create({ poNumber, receivedOn, lines })).toObject();
  await recordAudit({
    subjectKind: 'system',
    subjectId: `goods-receipt:${receipt._id}`,
    actor: actor.name,
    actorId: actor.id,
    action: 'goods_receipt_recorded',
    detail: `Delivery slip for ${poNumber} received ${receivedOn}: ${lines.map((l) => `${l.qty} x ${l.sku}`).join(', ')}.`,
  });
  const rechecked = await recheckFor(poNumber, 'A delivery slip');
  return { receipt: { id: String(receipt._id), poNumber, receivedOn, lines }, rechecked };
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
