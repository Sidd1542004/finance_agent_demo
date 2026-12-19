// Proposals, built by code from the records (never by the model): for each
// invoice the run gathered, the action the existing rules allow that fits its
// checks, the role that must decide it, a suggested note, and a reason written
// from the records (the model may write a better one: reasons.js).
//
//   approve           clean: no failed check, nothing unconfirmed, approval allowed      approver
//   approve_received  billed for more than was delivered, the received quantity payable  approver
//   hold              the price is above the PO, or no delivery slip is recorded          reviewer
//   ask_supplier      a quantity, price or GST variance: opens the "Ask the supplier"
//                     panel for the person to draft and send (never drafted here)          reviewer or approver
//   reject            invalid ABN, unknown supplier and no purchase order                  approver
//   schedule_payment  approved and not scheduled: on its due date (or the next slot)       payer
//
// An action is only proposed if the invoice's own allowed actions (lifecycle.js,
// through the get_invoice tool) have it enabled now.

import { plain } from './graphState.js';

export const DECISIONS = Object.freeze(['approve', 'approve_received', 'reject', 'hold', 'request_correction', 'edit_fields', 'link_po', 'rerun', 'clear_duplicate']);
const VARIANCE = ['quantity_match', 'price_match', 'tax_charged'];

export const PROPOSAL_KINDS = Object.freeze({
  approve: Object.freeze({ action: 'approve', roles: ['approver'], label: 'Approve' }),
  approve_received: Object.freeze({ action: 'approve_received', roles: ['approver'], label: 'Approve what arrived' }),
  hold: Object.freeze({ action: 'hold', roles: ['reviewer'], label: 'Put on hold' }),
  ask_supplier: Object.freeze({ action: null, roles: ['reviewer', 'approver'], label: 'Ask the supplier' }),
  reject: Object.freeze({ action: 'reject', roles: ['approver'], label: 'Reject' }),
  schedule_payment: Object.freeze({ action: 'schedule_payment', roles: ['payer'], label: 'Schedule the payment' }),
});

const money = (n, cur) => (Number.isFinite(n) ? `${cur || 'AUD'} ${Number(n).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : 'the amount');

/** The compact facts kept for one invoice from get_invoice (no invoice text, no bank details). */
export function invoiceFacts(d) {
  return {
    id: d.id,
    invoiceNumber: d.invoiceNumber ?? null,
    supplier: plain(d.supplier),
    supplierAbn: d.matchedSupplier?.abn ?? d.supplierAbn ?? null,
    total: d.total ?? null,
    currency: d.currency ?? null,
    status: d.status ?? null,
    dueDate: d.dueDate ?? d.due?.date ?? null,
    poNumber: d.matchedPo ?? d.poNumber ?? null,
    receivedTotal: d.receivedOnly?.total ?? null,
    approval: d.approval?.decision ?? null,
    payment: d.payment ? (d.payment.status ?? 'scheduled') : null,
    // Problems: failed checks, and unconfirmed ones that block approval.
    checks: (d.checks || []).filter((c) => c.status === 'fail' || (c.status === 'unverified' && c.blocking)).map((c) => ({ id: c.id, status: c.status, detail: plain(c.detail) })),
    // What the rules allow on it now, and whether this person may take it.
    actions: (d.actions || []).filter((a) => a.enabled).map((a) => ({ id: a.id, role: a.role, permitted: Boolean(a.permitted), noteRequired: Boolean(a.noteRequired) })),
  };
}

/** Is this invoice in the person's own queue: a decision they may take on it now? */
export const isMine = (f) => f.actions.some((a) => a.permitted && DECISIONS.includes(a.id));

const failed = (f, id) => f.checks.some((c) => c.id === id && c.status === 'fail');
const unconfirmed = (f, id) => f.checks.some((c) => c.id === id && c.status === 'unverified');
const allowed = (f, id) => f.actions.find((a) => a.id === id) || null;

function proposal(kind, f, { note, why, noteRequired = false, args = null, warnings = [] }) {
  const k = PROPOSAL_KINDS[kind];
  return {
    kind,
    action: k.action,
    label: k.label,
    roles: [...k.roles],
    invoiceId: f.id,
    invoiceNumber: f.invoiceNumber,
    supplier: f.supplier,
    total: f.total,
    currency: f.currency,
    dueDate: f.dueDate,
    poNumber: f.poNumber,
    fromStatus: f.status,
    problems: f.checks.map((c) => c.id),
    problemDetails: f.checks.map((c) => ({ id: c.id, detail: c.detail })),
    receivedTotal: kind === 'approve_received' ? f.receivedTotal : null,
    note,
    noteRequired,
    args,
    warnings,
    why: { text: why, source: 'records' },
    status: 'waiting',
  };
}

/** The proposals for one invoice of a person's queue (none when no rule fits: a person looks at it). */
export function decisionProposalsFor(f) {
  const out = [];
  const po = f.poNumber ? ` ${f.poNumber}` : '';
  const variance = VARIANCE.some((id) => failed(f, id));
  const reject = allowed(f, 'reject');
  if (reject && failed(f, 'supplier_tax_id') && failed(f, 'supplier_known') && failed(f, 'po_found')) {
    out.push(
      proposal('reject', f, {
        note: 'Rejected: the ABN is not valid, the supplier is not on the approved list and there is no purchase order.',
        noteRequired: true,
        why: 'The ABN is not valid, the supplier is not on the approved list, and no purchase order was found.',
      }),
    );
    return out;
  }
  if (failed(f, 'quantity_match') && allowed(f, 'approve_received') && f.receivedTotal !== null) {
    out.push(
      proposal('approve_received', f, {
        note: 'Approving the quantity received; the rest when it arrives.',
        noteRequired: Boolean(allowed(f, 'approve_received').noteRequired),
        why: `It bills for more than was delivered; approving what arrived pays ${money(f.receivedTotal, f.currency)} of ${money(f.total, f.currency)}.`,
      }),
    );
  } else if (failed(f, 'price_match') && allowed(f, 'hold')) {
    out.push(
      proposal('hold', f, {
        note: `On hold: the price is above purchase order${po}; waiting for the supplier to confirm it.`,
        noteRequired: true,
        why: `The price billed is above purchase order${po}, so it should wait until the supplier confirms the price.`,
      }),
    );
  } else if (unconfirmed(f, 'quantity_match') && allowed(f, 'hold')) {
    out.push(
      proposal('hold', f, {
        note: `On hold: no delivery slip is recorded for${po || ' the order'} yet.`,
        noteRequired: true,
        why: `No delivery slip is recorded for${po || ' the order'}, so the goods are not confirmed as delivered.`,
      }),
    );
  } else if (f.checks.length === 0 && allowed(f, 'approve')) {
    out.push(
      proposal('approve', f, {
        note: 'Checked against the purchase order and the delivery.',
        noteRequired: Boolean(allowed(f, 'approve').noteRequired),
        why: `Every check passed${po ? ` against purchase order${po} and its delivery` : ''}, so ${money(f.total, f.currency)} is ready for approval.`,
      }),
    );
  }
  if (variance) {
    const what = failed(f, 'tax_charged') ? 'the GST charged' : failed(f, 'price_match') ? 'the price billed' : 'the quantity billed';
    out.push(
      proposal('ask_supplier', f, {
        note: '',
        why: `There is a difference in ${what}; ask the supplier for a credit note or a corrected invoice.`,
      }),
    );
  }
  return out;
}

/** The proposal to schedule one approved invoice's payment, with its warnings. */
export function paymentProposalFor(f, { date, nextSlot, bank, openQuery }) {
  if (!allowed(f, 'schedule_payment') || f.payment) return null;
  const warnings = [];
  if (bank !== 'verified') warnings.push('unverified_bank_details');
  if (openQuery) warnings.push('open_supplier_query');
  const onDue = date === f.dueDate;
  return proposal('schedule_payment', f, {
    note: onDue ? `Scheduled for its due date, ${date}.` : `Scheduled for the next possible date, ${date}.`,
    args: { method: 'EFT', scheduledFor: date, ...(nextSlot && !onDue ? { scheduledTime: nextSlot } : {}) },
    warnings,
    why: onDue
      ? `Approved for ${money(f.total, f.currency)} and due on ${date}.`
      : `Approved for ${money(f.total, f.currency)}; its due date ${f.dueDate || 'is not set'}${f.dueDate ? ' cannot be used' : ''}, so the next possible date is ${date}.`,
  });
}

export const WARNINGS = Object.freeze({
  unverified_bank_details: "The supplier's bank details are not verified: the bank payment will be refused until a second person approves them.",
  open_supplier_query: 'A query to the supplier about this invoice is still open.',
});

/**
 * Number them p1, p2, ... in the order the starter decides them: the ones the
 * starter may decide first, then the ones waiting for another role. At most `limit`.
 */
export function orderProposals(list, starterRoles, limit) {
  const mine = (p) => p.roles.some((r) => starterRoles.includes(r));
  const ordered = [...list.filter(mine), ...list.filter((p) => !mine(p))];
  return { proposals: ordered.slice(0, limit).map((p, i) => ({ ...p, id: `p${i + 1}` })), cut: ordered.length > limit };
}
