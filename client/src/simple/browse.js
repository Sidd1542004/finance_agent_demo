// Simple mode, the pages that close the Full-view gaps (docs/simple-view-checklist.md):
// pure helpers, tested in client/test/browse.test.js. What a person may do always
// comes from the server (the invoice's `actions`, the routes' role checks); these
// only choose what to show.

import { hasRole } from '../format.js';

// ---------- the invoices page ----------

const unmatched = (inv) => (inv.checks || []).some((c) => c.id === 'unmatched' && c.status === 'fail');

/** The status filter on the invoices page: [value, label, statuses, test (optional)]. */
export const STATUS_FILTERS = Object.freeze([
  ['all', 'Every status', null],
  ['waiting', 'Waiting for a decision', ['under_review', 'needs_review', 'on_hold', 'received', 'processing']],
  ['unmatched', 'Unmatched: no supplier or purchase order', ['under_review', 'needs_review', 'on_hold'], unmatched],
  ['approved', 'Approved, to pay', ['approved', 'payment_failed']],
  ['paying', 'Payment scheduled', ['payment_pending']],
  ['paid', 'Paid', ['payment_completed']],
  ['rejected', 'Rejected', ['rejected']],
  ['cancelled', 'Cancelled', ['cancelled']],
  ['failed', 'Could not be read', ['failed']],
]);

const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');

/** Invoices matching the search (number or supplier, punctuation and case ignored) and the status filter. */
export function filterInvoices(items = [], { search = '', status = 'all' } = {}) {
  const [, , want = null, test = null] = STATUS_FILTERS.find(([v]) => v === status) || [];
  const q = norm(search);
  return items.filter((inv) => {
    if (want && !want.includes(inv.status)) return false;
    if (test && !test(inv)) return false;
    if (!q) return true;
    const e = inv.extracted || {};
    return norm(e.invoiceNumber).includes(q) || norm(e.vendorName).includes(q);
  });
}

// ---------- one invoice's page ----------

/**
 * The actions an invoice page offers: every one the server allows this person
 * now (enabled and permitted), in this order. Approving, rejecting and the other
 * decisions stay in the review wizard; scheduling payments in the payment run.
 */
export const PAGE_ACTIONS = Object.freeze({
  reverse_approval: { label: 'Reverse the approval', help: 'Take back the approval: the invoice is rejected and will not be paid. Say why.' },
  reopen: { label: 'Reopen for review', help: 'Send it back to be reviewed again. Say why.' },
  cancel: { label: 'Cancel the invoice', help: 'It will never be paid. Say why.' },
  payment_failed: { label: 'Mark the payment failed', help: 'The payment did not go through. Say what happened; it can be scheduled again.' },
  start_recovery: { label: 'Start recovery', help: 'It was paid but should not have been (or paid too much): record that you are getting the money back.' },
  close_recovery: { label: 'Close recovery', help: 'Record how the recovery ended.' },
  edit_fields: { label: 'Edit fields', help: 'Correct what the reader got wrong. The agent checks it again on the corrected values. Say what you changed.' },
  link_po: { label: 'Link a purchase order', help: 'Choose the purchase order it belongs to. The agent matches it again.' },
  rerun: { label: 'Process again', help: 'The agent reads and checks it again against the latest records.' },
});

export function pageActions(detail) {
  return Object.keys(PAGE_ACTIONS)
    .map((id) => (detail?.actions || []).find((a) => a.id === id && a.enabled && a.permitted))
    .filter(Boolean)
    .map((a) => ({ id: a.id, ...PAGE_ACTIONS[a.id], noteRequired: Boolean(a.noteRequired) }));
}

/** Preset questions for the Ask panel on an invoice page. */
export function askPresets(invoice) {
  const e = invoice?.extracted || {};
  const n = e.invoiceNumber;
  if (!n) return [];
  const out = [`Why is ${n} in its current status?`, `What is ${n} waiting for?`, `Has ${n} been paid?`];
  if (e.vendorName) out.push(`What else is open for ${e.vendorName}?`);
  return out;
}

// ---------- payments ----------

/** The payment-history filter, as on Full view's Payments screen. */
export const PAYMENT_FILTERS = Object.freeze([
  ['queued', 'Scheduled'],
  ['processing', 'Processing'],
  ['paid', 'Completed'],
  ['failed', 'Failed'],
  ['cancelled', 'Cancelled'],
]);

/**
 * Notices to the supplier this person may draft for a payment: payers only in
 * Simple mode (reviewers get no payment notices), one of each kind.
 */
export function noticeDrafts(payment, notices = [], user) {
  if (!payment || !hasRole(user, 'payer')) return [];
  const out = [];
  if (payment.status === 'processing' && !notices.some((n) => n.kind === 'payment_processing')) out.push({ kind: 'payment_processing', label: 'Draft an “in progress” notice' });
  if (payment.status === 'failed' && !notices.some((n) => n.kind === 'payment_failed' && n.status !== 'discarded'))
    out.push({ kind: 'payment_failed', label: 'Draft a “not completed” notice' });
  return out;
}

// ---------- bank statements ----------

/** Who may do what with bank statements (the routes: upload, process again and resolve lines are the payer's). */
export function statementRights(user) {
  const payer = hasRole(user, 'payer');
  return { canUpload: payer, canRerun: payer, canResolve: payer, canLook: payer || hasRole(user, 'approver') };
}

// ---------- reports ----------

/** This month and the eleven before it, newest first: [{ value: 'YYYY-MM', label }]. */
export function recentMonths(now = new Date(), count = 12) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    out.push({
      value: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`,
      label: d.toLocaleDateString('en-AU', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
    });
  }
  return out;
}

// ---------- Full view is for administrators ----------

/**
 * The view to show: administrators choose (the address, then their remembered
 * choice, then Simple); everyone else always gets Simple, whatever the address
 * or a saved preference says. A presentation choice: the server checks every role.
 */
export function effectiveView(user, { asked = null, remembered = null } = {}) {
  if (!user) return null;
  if (!hasRole(user, 'admin')) return 'simple';
  return asked || remembered || 'simple';
}

/** Only administrators see the Simple / Full switch and the "open the full screen" links. */
export const mayUseFullView = (user) => hasRole(user, 'admin');
