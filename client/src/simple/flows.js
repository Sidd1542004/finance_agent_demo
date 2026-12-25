// The rules for what Simple mode's wizards show (Stage 2: payment run, scheduled
// payments, bank-detail changes, supplier emails, reconciliation, reports, the
// review wizard's "More actions"). Nothing here decides anything: every action
// is the existing endpoint's, which checks roles, notes, segregation of duties
// and compare-and-set, and writes the audit entry. Pure, so the tests run in Node.

import { hasRole } from '../format.js';

export const money = (n, currency = 'AUD') =>
  Number.isFinite(n) ? `${currency || 'AUD'} ${Number(n).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------- the payment run (payers) ----------

/** Approved invoices to pay, overdue first, then by due date; with the total. */
export function dueList(items = [], today) {
  const rows = items.map((i) => ({ ...i, overdue: Boolean(i.dueDate && i.dueDate < today) }));
  rows.sort((a, b) => Number(b.overdue) - Number(a.overdue) || (a.dueDate || '9999').localeCompare(b.dueDate || '9999'));
  const total = Math.round(rows.reduce((s, r) => s + ((r.currency || 'AUD') === 'AUD' && Number.isFinite(r.amount) ? r.amount : 0), 0) * 100) / 100;
  return { rows, total, overdue: rows.filter((r) => r.overdue).length };
}

/**
 * What to check before paying one invoice: [{ id, text, tone }]. Problems are never hidden:
 * every warning that applies is listed. supplier: from GET /api/suppliers (null: not on file).
 */
export function paymentWarnings({ supplier, openQuery = false, now = Date.now(), agentReason = null }) {
  const out = [];
  // Why the agent left this one for a payer (e.g. above the automatic payment limit).
  if (agentReason) out.push({ id: 'agent_left', text: `Not scheduled by the agent: ${agentReason}`, tone: 'check' });
  if (!supplier) out.push({ id: 'no_supplier', text: 'The supplier is not on file, so there are no verified bank details to pay.', tone: 'bad' });
  else if (supplier.state === 'change_pending')
    out.push({ id: 'change_pending', text: `A change to ${supplier.name}'s bank details is waiting for approval: bank payments are blocked until it is decided.`, tone: 'bad' });
  else if (supplier.state !== 'verified')
    out.push({ id: 'unverified', text: `${supplier.name} has no verified bank details: a bank payment will be refused until a second person approves them.`, tone: 'bad' });
  const changed = supplier?.beneficiary?.verifiedAt ? new Date(supplier.beneficiary.verifiedAt).getTime() : null;
  if (changed && now - changed < 14 * DAY_MS)
    out.push({
      id: 'recently_changed',
      text: `${supplier.name}'s bank details changed recently. Make sure the change was confirmed with the supplier before paying.`,
      tone: 'check',
    });
  if (openQuery) out.push({ id: 'open_query', text: 'A query to the supplier about this invoice is still open.', tone: 'check' });
  return out;
}

/**
 * Paying by cheque because the supplier's bank details are not verified: a
 * warning that stays on the warnings and schedule steps (and the Done list), or null.
 */
export function chequeWarning(row, method) {
  const unverified = (row?.warnings || []).some((w) => w.id === 'unverified' || w.id === 'no_supplier' || w.id === 'change_pending');
  if (method !== 'Cheque' || !unverified) return null;
  return { id: 'cheque_unverified', text: `Bank details not verified for ${row.supplier}: paying by cheque.`, tone: 'check' };
}

/** Not enough money in the simulated account for what goes through the bank: the shortfall, or null. */
export function cashShortfall(bankTotal, account) {
  const available = Number(account?.available ?? account?.balance);
  if (!Number.isFinite(available)) return null;
  const short = Math.round((bankTotal - available) * 100) / 100;
  return short > 0 ? short : null;
}

/** The date to pay on: the due date if a payment can still go then, otherwise the next possible date. */
export function defaultPayDate(dueDate, nextSlot) {
  if (!nextSlot?.date) return dueDate || null;
  return dueDate && dueDate >= nextSlot.date ? dueDate : nextSlot.date;
}

/**
 * Whether the payment run may schedule an invoice, from the server's schedule_payment
 * action: { allowed, reason }. Not allowed when it is missing, blocked by the invoice's
 * state, or not permitted to this person (their role, or segregation of duties: the
 * person who approved it may not pay it).
 */
export function scheduleState(action) {
  if (!action) return { allowed: false, reason: null };
  if (action.enabled && action.permitted) return { allowed: true, reason: null };
  return { allowed: false, reason: action.reason || null };
}

// ---------- scheduled payments ----------

/** What a person may do with a scheduled payment (the invoice's actions decide; this only labels). */
export const PAYMENT_ACTIONS = Object.freeze({
  reschedule_payment: { label: 'Reschedule', help: 'Change the date, time or method before it is sent.' },
  cancel_payment: { label: 'Cancel the payment', help: 'Stop it before it is sent. The invoice stays approved. Say why.' },
  record_payment: { label: 'Record a manual payment', help: 'It was paid outside the system (cheque or other): enter the reference.' },
});

// ---------- bank-detail changes ----------

/** Who may do what with a supplier's pending change. user: the signed-in person. */
export function bankChangeRights(supplier, user) {
  const p = supplier?.pending || null;
  const mine = Boolean(p && String(p.proposedById) === String(user?.id));
  return {
    pending: p,
    mine,
    canReveal: Boolean(supplier?.canReveal),
    canApprove: Boolean(p) && !mine && hasRole(user, 'approver', 'admin'),
    canReject: Boolean(p) && (mine || hasRole(user, 'approver', 'admin')),
    canPropose: !p && hasRole(user, 'payer', 'admin'),
  };
}

// ---------- supplier emails ----------

const INTENT = {
  payment_status: 'asks when invoices will be paid',
  bank_details_change: 'asks to change their bank or payment details',
  dispute: 'raises a dispute or a complaint',
  other: 'asks about something else',
};

/** One sentence: who wrote (known or not), what they asked, which invoices. */
export function emailSentence(query) {
  const u = query?.understood || {};
  const who = query?.supplier?.name ? `${query.supplier.name} (a known supplier)` : `${query?.from || 'Someone'} (not a supplier we know)`;
  const nums = u.invoiceNumbers || [];
  return `${who} ${INTENT[u.intent] || INTENT.other}${nums.length ? `, about ${nums.join(', ')}` : ''}.`;
}

/** Which second step: a reply to check and send, the bank-detail check (never answered here), or a person decides. */
export function emailPath(query) {
  const u = query?.understood || {};
  const bank = u.intent === 'bank_details_change' || (query?.checks || []).some((c) => /bank/i.test(c.id || '') && c.status === 'fail');
  if (bank) return 'bank';
  if (query?.draft?.body) return 'reply';
  return 'person';
}

// ---------- reconciliation ----------

export const OPEN_LINE = ['suggested', 'exception', 'unmatched'];

/** The statement lines waiting for a person, one per screen, oldest statement first. */
export function openLines(statements = []) {
  return statements.flatMap((s) => (s.lines || []).filter((l) => OPEN_LINE.includes(l.status)).map((l) => ({ statementId: s._id, n: l.n, line: l })));
}

/** Does this answer need a note? Confirming a line whose amount differs, or saying "not this one". */
export const lineNoteNeeded = (line, action) => action === 'dismiss' || (action === 'confirm' && line?.kind === 'amount_differs');

// ---------- the review wizard's "More actions" ----------

export const MORE_ACTIONS = Object.freeze({
  edit_fields: { label: 'Edit fields', help: 'Correct what the reader got wrong. The agent checks it again on the corrected values. Say what you changed.' },
  link_po: { label: 'Link a purchase order', help: 'Choose the purchase order it belongs to. The agent matches it again.' },
  rerun: { label: 'Process again', help: 'The agent reads and checks it again against the latest records.' },
  cancel: { label: 'Cancel the invoice', help: 'It will never be paid. Say why.' },
});

/** The extra actions the server allows this person now, in a fixed order, with their note rule. */
export function moreActions(detail) {
  return Object.keys(MORE_ACTIONS)
    .map((id) => (detail?.actions || []).find((a) => a.id === id && a.enabled && a.permitted))
    .filter(Boolean)
    .map((a) => ({ id: a.id, ...MORE_ACTIONS[a.id], noteRequired: Boolean(a.noteRequired) }));
}

/** An audit entry in plain words: "17 Nov, 9:08 pm · Rita Reviewer: hold (Needs Review → On Hold)". */
export function historyLine(e, labels = {}) {
  const at = e.at ? new Date(e.at).toLocaleString('en-AU', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '';
  const move = e.from && e.to && e.from !== e.to ? ` (${labels[e.from] || e.from} → ${labels[e.to] || e.to})` : '';
  return `${at}${at ? ' · ' : ''}${e.actor || 'Someone'}: ${String(e.action || '').replace(/_/g, ' ')}${move}`;
}

export const remainingText = (n, what = 'line') => (n ? `${plural(n, what)} still waiting.` : `No ${what}s left: all done.`);
