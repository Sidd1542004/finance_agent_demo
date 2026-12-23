// The "Review an invoice" wizard's rules for what to show (SimpleApp: screen=review).
// Nothing here decides anything: the choices are the invoice's own actions from
// the server (GET /api/invoices/:id, `actions`, each with enabled and permitted
// for the signed-in person), only shown in plain words.

import { ACTION_PLAIN, NOTE_SUGGESTION, RERUN_UNREAD, isProblem } from './plain.js';
import { hasRole } from '../format.js';

export const VARIANCE_CHECKS = ['quantity_match', 'price_match', 'tax_charged'];

/** The checks split for step 1: problems (always shown) and the ones that passed (folded away). */
export function splitChecks(checks = []) {
  return { problems: checks.filter(isProblem), passed: checks.filter((c) => c.status === 'pass'), other: checks.filter((c) => !isProblem(c) && c.status !== 'pass') };
}

/**
 * The choices for step 2: the actions the server says this person may take now
 * (enabled and permitted) that Simple mode explains, in its order; then "Ask
 * the supplier" when a quantity, price or GST check failed and the person may
 * draft a query. [{ id, label, help, noteRequired, kind: 'action' | 'ask' }]
 */
export function decideOptions(detail, user) {
  const order = Object.keys(ACTION_PLAIN);
  const unread = notReadYet(detail);
  const plain = (id) => (id === 'rerun' && unread ? RERUN_UNREAD : ACTION_PLAIN[id]);
  const actions = (detail?.actions || [])
    .filter((a) => a.enabled && a.permitted && ACTION_PLAIN[a.id])
    .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
    .map((a) => ({ id: a.id, label: plain(a.id).label, help: plain(a.id).help, noteRequired: Boolean(a.noteRequired), kind: 'action' }));
  const variance = (detail?.invoice?.checks || []).some((c) => c.status === 'fail' && VARIANCE_CHECKS.includes(c.id));
  if (variance && hasRole(user, 'reviewer', 'approver', 'admin'))
    actions.push({
      id: 'ask_supplier',
      label: 'Ask the supplier',
      help: 'Draft an email asking for a credit note or a corrected invoice. You check it before it is sent.',
      noteRequired: false,
      kind: 'ask',
    });
  return actions;
}

/** The agent never read this invoice: still Received, with no agent run (an import cut off by a restart). */
export const notReadYet = (detail) => detail?.invoice?.status === 'received' && !detail?.run;

/** The note to start from (the person can change it). */
export const suggestedNote = (actionId) => NOTE_SUGGESTION[actionId] ?? '';

/** Can the note be sent? A required note must have words beyond the suggestion's empty prompt. */
export function noteReady(option, note) {
  if (!option?.noteRequired) return true;
  const text = String(note || '').trim();
  return text.length >= 3 && !/[:]$/.test(text) && !/ for$/.test(text);
}

/** Ordered / Delivered / Billed, one row per invoice line matched to the purchase order. */
export function quantityRows(invoice) {
  return (invoice?.lineMatches || [])
    .filter((l) => l.onPo)
    .map((l) => ({
      item: [l.poDescription || l.description, l.sku ? `(${l.sku})` : null].filter(Boolean).join(' '),
      ordered: l.qtyOrdered ?? '—',
      delivered: l.qtyReceived === null || l.qtyReceived === undefined ? 'no slip' : l.qtyReceived,
      billed: l.qtyInvoiced ?? '—',
      differs: (l.qtyReceived !== null && l.qtyReceived !== undefined && l.qtyInvoiced > l.qtyReceived) || (l.qtyOrdered !== null && l.qtyInvoiced > l.qtyOrdered),
      poPrice: l.pricePo,
      billedPrice: l.priceInvoiced,
      priceDiffers: Number.isFinite(l.pricePo) && Number.isFinite(l.priceInvoiced) && !l.priceOk,
    }));
}

const isoDay = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const readableDates = (s) => String(s).replace(isoDay, (_, y, m, d) => `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`);

/**
 * Step 1's first sentence, from the server's state reason (GET /api/invoices/:id/state):
 * where it stands, what stops it, and why it is overdue. The list of failed check codes
 * is left out: the problems below say each one in plain words.
 */
export function stateSentence(state) {
  if (!state) return '';
  const blockers = (state.blockers || []).filter((b) => !/^\d+ failed checks? need/.test(b));
  return readableDates([`It is in ${state.statusLabel || state.status}.`, ...blockers, state.overdueCause].filter(Boolean).join(' '));
}

/** Was the action refused because the invoice changed meanwhile (compare-and-set)? */
export const isConflict = (err) => err?.status === 409;

/** The next invoice to look at after this one (Skip): the following one in the order, or the first. */
export function nextInQueue(ids = [], current) {
  const others = ids.filter((x) => x !== current);
  if (!others.length) return null;
  const i = ids.indexOf(current);
  return i >= 0 && i + 1 < ids.length ? ids[i + 1] : others[0];
}

/** The remaining invoices for this person after this one, in their order. */
export const remainingAfter = (ids = [], current) => ids.filter((id) => id !== current);
