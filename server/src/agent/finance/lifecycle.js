// Invoice status lifecycle: the statuses, which moves are allowed, and which
// actions a person can take in each status. The backend enforces all of it;
// the dashboard only shows what the backend says is allowed.
//
//   received -> processing -> under_review | needs_review | on_hold | failed   (the agent)
//   under_review / needs_review / on_hold -> approved | rejected | cancelled   (a person)
//   approved -> payment_pending -> payment_completed | payment_failed          (payment)
//   payment_pending -> payment_processing -> payment_completed | payment_failed
//     (bank-routed payments: EFT, BPAY, Card. The simulated bank accepted the
//     instruction; only its confirmed SUCCESS completes the invoice. While
//     processing, nothing can cancel, reverse or reopen it.)
//   payment_pending -> approved   ("Cancel payment": the scheduled payment is
//     cancelled before it was submitted; the invoice stays approved)
//   approved / payment_pending -> rejected (approval reversed, payment stopped)
//   payment_failed -> payment_pending (retry) | cancelled
//   payment_completed: final. A recovery can be opened; the payment is kept.
//   approved / payment_pending / payment_failed / rejected / cancelled -> needs_review
//     ("Reopen for review": undoes an accidental decision. Cancels a queued
//     payment first; refused once the payment is actually paid - a recovery
//     must be opened for that instead.)
//
// "under_review" means ELIGIBLE FOR APPROVAL REVIEW: it scored at or above the
// threshold with no exceptions. It is never approved without a person.

import { namesEqual } from './rules.js';
import { effectiveRoles, actorProblem, isTrustedActor } from '../../auth/roles.js';

export const STATUS_LABEL = {
  received: 'Received',
  processing: 'Processing',
  under_review: 'Under Review',
  needs_review: 'Needs Review',
  on_hold: 'On Hold',
  approved: 'Approved',
  payment_pending: 'Payment Pending',
  payment_processing: 'Payment Processing',
  payment_completed: 'Payment Completed',
  payment_failed: 'Payment Failed',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
  failed: 'Could not process',
};

export const STATUSES = Object.keys(STATUS_LABEL);
export const AWAITING_DECISION = ['under_review', 'needs_review', 'on_hold'];
export const APPROVED = ['approved', 'payment_pending', 'payment_processing', 'payment_completed', 'payment_failed'];
export const CLOSED = ['payment_completed', 'rejected', 'cancelled'];

export const TRANSITIONS = {
  received: ['processing'],
  processing: ['under_review', 'needs_review', 'on_hold', 'failed'],
  under_review: ['approved', 'rejected', 'cancelled', 'on_hold', 'processing'],
  needs_review: ['approved', 'rejected', 'cancelled', 'on_hold', 'processing'],
  on_hold: ['approved', 'rejected', 'cancelled', 'processing'],
  failed: ['processing', 'rejected', 'cancelled'],
  approved: ['payment_pending', 'rejected', 'cancelled', 'needs_review'],
  payment_pending: ['payment_completed', 'payment_failed', 'payment_processing', 'approved', 'rejected', 'cancelled', 'needs_review'],
  payment_processing: ['payment_completed', 'payment_failed'],
  payment_failed: ['payment_pending', 'cancelled', 'needs_review'],
  payment_completed: [],
  rejected: ['needs_review'],
  cancelled: ['needs_review'],
};

export const canTransition = (from, to) => (TRANSITIONS[from] || []).includes(to);

// Segregation of duties (SEGREGATE_DUTIES=true): the approver of an invoice
// cannot also schedule or record its payment, by hand or by matching a bank line.
export const SAME_PERSON_PAYS = 'The person who approved an invoice cannot also schedule or record its payment.';
/** Did this person approve it? Compared by account when both are known; by name for older, typed approvals. */
export function approvedBySamePerson(approval, actorId, who) {
  if (!approval?.decidedBy) return false;
  if (actorId && approval.decidedById) return String(approval.decidedById) === String(actorId);
  return String(approval.decidedBy).toLowerCase() === String(who || '').toLowerCase();
}

// Checks that stop a full approval while they fail. A suspected duplicate must
// be cleared first; sums that don't add up need a corrected invoice; goods not
// received can only be approved for the received quantity.
export const APPROVAL_BLOCKERS = {
  ai_reader_unavailable:
    'It was read by the basic rules reader because the AI reader was unavailable. Process it again when the AI reader is back, or check it against the original and correct its fields with Edit fields.',
  duplicate: 'It may be a duplicate. Confirm it is not a duplicate first.',
  arithmetic: "The invoice's amounts don't add up. Request a corrected invoice.",
  quantity_match: 'More is invoiced than can be paid for. Approve the received quantity only, or request a corrected invoice.',
};

// Payments sent through the (simulated) bank are confirmed by the bank only.
export const BANK_ROUTED = 'This payment goes through the simulated bank, which confirms it. It cannot be recorded by hand.';
export const PROCESSING = 'The simulated bank is processing this payment. It cannot be cancelled now: it will complete or fail. If it completes, start a recovery.';

export const failedChecks = (invoice) => (invoice?.checks || []).filter((c) => c.status === 'fail');

// A check that could not be confirmed and must not be passed over: today only
// quantity_match when goods have no delivery slip (matching.js). It counts like a
// failure for where the invoice goes and for approval, but is shown as unverified.
export const blockingUnverified = (checks) => (checks || []).filter((c) => c.status === 'unverified' && c.blocking === true);
export const UNVERIFIED_BLOCKERS = {
  quantity_match:
    'No delivery slip (goods receipt) is recorded for the purchase order, so delivery is not confirmed. Once the receipt is in the accounting system, process the invoice again.',
};

export const SUPPLIER_UNIDENTIFIED = 'Approval blocked: supplier could not be identified. Identify and verify the supplier before approving this invoice.';

// No supplier name was read from the invoice, or the only name read is the
// customer's. Nothing else stands in for it: not the customer's name, a
// similar or suggested supplier, a VAT number, a purchase order, or an ABN
// match. A missing ABN on its own is a separate check and does not apply here.
export function supplierIdentityBlock(invoice) {
  const e = invoice?.extracted || {};
  const name = String(e.vendorName ?? '').trim();
  if (!name || (e.customerName && namesEqual(name, e.customerName))) return SUPPLIER_UNIDENTIFIED;
  return null;
}

// A purchase order is linked but the PO check fails: the PO was raised with a
// different supplier, or the invoice's supplier is not confirmed. Paying
// against someone else's PO is never approved, with or without a note.
export function poOwnershipBlock(invoice) {
  const po = invoice?.match?.po;
  if (!po || !failedChecks(invoice).some((c) => c.id === 'po_found')) return null;
  return `The linked purchase order ${po.poNumber} was raised with ${po.vendorName}, and this invoice's supplier is not confirmed as ${po.vendorName}. Verify supplier ownership first: correct the supplier, or reject the invoice and ask for one against the right purchase order.`;
}

// Where the agent leaves an invoice, from its checks.
export function statusFromChecks(checks) {
  const failed = [...checks.filter((c) => c.status === 'fail'), ...blockingUnverified(checks)];
  if (failed.some((c) => c.severity === 'review')) return 'needs_review';
  if (failed.length) return 'on_hold';
  return 'under_review';
}

/**
 * Actions a person can take.
 *   from   statuses the action is allowed in
 *   to     resulting status (null = unchanged, or decided by re-running the agent)
 *   note   'required' | 'optional' | 'if_exceptions' (required when checks failed)
 *   role   'reviewer' | 'approver' | 'payer' (the signed-in actor's roles; see auth/roles.js)
 */
// An invoice still Received this long after it was created, with no agent run, was
// never read (its import or upload was cut off): it may be processed again.
export const STUCK_AFTER_MS = 60 * 1000;

/** What blockedReason needs to know about the agent for a Received invoice ({ agentRun, receivedAgoMs }). */
export function readerState(invoice, hasRun, now = Date.now()) {
  if (invoice?.status !== 'received') return {};
  return { agentRun: Boolean(hasRun), receivedAgoMs: now - new Date(invoice.createdAt || now).getTime() };
}

export const ACTIONS = {
  approve: { label: 'Approve', from: AWAITING_DECISION, to: 'approved', note: 'if_exceptions', role: 'approver', confirm: true },
  approve_received: { label: 'Approve received quantity only', from: AWAITING_DECISION, to: 'approved', note: 'optional', role: 'approver', confirm: true },
  reject: { label: 'Reject', from: [...AWAITING_DECISION, 'failed'], to: 'rejected', note: 'required', role: 'approver', confirm: true },
  hold: { label: 'Place on hold', from: ['under_review', 'needs_review'], to: 'on_hold', note: 'required', role: 'reviewer' },
  request_correction: { label: 'Request corrected invoice', from: AWAITING_DECISION, to: 'on_hold', note: 'required', role: 'reviewer' },
  link_po: { label: 'Link purchase order', from: AWAITING_DECISION, to: null, note: 'optional', role: 'reviewer' },
  clear_duplicate: { label: 'Not a duplicate', from: AWAITING_DECISION, to: null, note: 'required', role: 'approver', confirm: true },
  // Also from Received, for an invoice the agent never started reading (an import
  // cut off by a restart): see blockedReason and readerState.
  rerun: { label: 'Process again', from: [...AWAITING_DECISION, 'failed', 'received'], to: null, note: 'optional', role: 'reviewer' },
  // Correct fields the reader got wrong. The agent then checks the invoice
  // again on the corrected values; nothing is approved by correcting it.
  edit_fields: { label: 'Edit fields', from: [...AWAITING_DECISION, 'failed'], to: null, note: 'required', role: 'reviewer' },
  schedule_payment: { label: 'Schedule payment', from: ['approved', 'payment_failed'], to: 'payment_pending', note: 'optional', role: 'payer', confirm: true },
  // Change the date, time or method of a payment that has not been submitted yet.
  reschedule_payment: { label: 'Reschedule payment', from: ['payment_pending'], to: null, note: 'optional', role: 'payer', confirm: true },
  // Stop a scheduled payment before it is submitted; the invoice stays approved.
  cancel_payment: { label: 'Cancel payment', from: ['payment_pending'], to: 'approved', note: 'required', role: 'payer', confirm: true },
  record_payment: { label: 'Record payment', from: ['payment_pending'], to: 'payment_completed', note: 'optional', role: 'payer', confirm: true },
  payment_failed: { label: 'Mark payment failed', from: ['payment_pending'], to: 'payment_failed', note: 'required', role: 'payer' },
  reverse_approval: { label: 'Reverse approval', from: ['approved', 'payment_pending'], to: 'rejected', note: 'required', role: 'approver', confirm: true },
  cancel: { label: 'Cancel invoice', from: [...AWAITING_DECISION, 'failed', 'approved', 'payment_failed'], to: 'cancelled', note: 'required', role: 'approver', confirm: true },
  // Undo an accidental decision: puts the invoice back in front of a person,
  // instead of leaving it approved, rejected or cancelled by mistake. Refused
  // once the payment has actually gone out (see blockedReason) - that needs
  // the separate, explicit recovery workflow instead.
  reopen: {
    label: 'Reopen for review',
    from: ['approved', 'payment_pending', 'payment_failed', 'rejected', 'cancelled'],
    to: 'needs_review',
    note: 'required',
    role: 'approver',
    confirm: true,
  },
  start_recovery: { label: 'Start recovery', from: ['payment_completed'], to: null, note: 'required', role: 'approver', confirm: true },
  close_recovery: { label: 'Close recovery', from: ['payment_completed'], to: null, note: 'required', role: 'approver' },
};

// The agent's own account (services/automation.js). It may only reject, put on hold, process
// again or schedule a payment, with the roles those need; whatever its roles, it never
// approves, clears a duplicate, reopens, reverses, cancels or records anything. Checked here,
// before anything changes, so no code path can make it approve.
export const AGENT_ID = 'system:agent';
export const AGENT_MAY = Object.freeze(['reject', 'hold', 'rerun', 'schedule_payment']);
export const AGENT_NEVER = 'The agent never does this on its own: a person must.';
export const isAgent = (actor) => String(actor?.id ?? '') === AGENT_ID;

export class ActionError extends Error {
  // `extra`: more for the client, for example { suggestion: { date, time } }.
  constructor(status, message, extra = null) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/**
 * Why an action cannot be taken right now, or null if it can.
 * `ctx` = { payment, receivedOnly, policy }
 */
export function blockedReason(invoice, actionId, ctx = {}) {
  const a = ACTIONS[actionId];
  if (!a) return 'Unknown action.';
  const status = invoice.status;
  if (!a.from.includes(status)) return `Not allowed while the invoice is ${STATUS_LABEL[status] || status}.`;
  const failedIds = failedChecks(invoice).map((c) => c.id);
  const recovery = invoice.recovery;

  switch (actionId) {
    case 'approve': {
      // Who is being paid comes first, then whose purchase order it is.
      if (supplierIdentityBlock(invoice)) return supplierIdentityBlock(invoice);
      if (poOwnershipBlock(invoice)) return poOwnershipBlock(invoice);
      const unconfirmed = blockingUnverified(invoice.checks)[0];
      if (unconfirmed) return UNVERIFIED_BLOCKERS[unconfirmed.id] || unconfirmed.detail;
      const b = failedIds.find((id) => APPROVAL_BLOCKERS[id]);
      if (b) return APPROVAL_BLOCKERS[b];
      if (typeof invoice.extracted?.total !== 'number') return 'The invoice has no total to approve.';
      return null;
    }
    case 'approve_received': {
      if (supplierIdentityBlock(invoice)) return supplierIdentityBlock(invoice);
      if (poOwnershipBlock(invoice)) return poOwnershipBlock(invoice);
      if (!failedIds.includes('quantity_match')) return 'Only for invoices that bill more than was received.';
      if (!ctx.receivedOnly) return 'There is nothing that can be paid for at the received quantity.';
      const other = failedIds.find((id) => id !== 'quantity_match' && APPROVAL_BLOCKERS[id]);
      return other ? APPROVAL_BLOCKERS[other] : null;
    }
    case 'clear_duplicate':
      return failedIds.includes('duplicate') ? null : 'The invoice is not flagged as a possible duplicate.';
    case 'rerun':
      // From Received only when the agent never started: no run, and not just arrived
      // (an import or upload starts its run within a second of creating the invoice).
      if (status !== 'received') return null;
      if (ctx.agentRun !== false) return 'The agent is already reading this invoice.';
      return ctx.receivedAgoMs >= STUCK_AFTER_MS ? null : 'The agent is about to read this invoice. If it is still Received in a minute, process it again.';
    case 'start_recovery':
      return recovery?.status === 'open' ? 'A recovery is already open.' : null;
    case 'close_recovery':
      return recovery?.status === 'open' ? null : 'There is no open recovery.';
    case 'record_payment':
      if (ctx.payment?.route === 'bank') return BANK_ROUTED;
      return ctx.payment?.status === 'queued' ? null : 'There is no pending payment to record.';
    case 'payment_failed':
      return ctx.payment?.route === 'bank' ? 'The simulated bank reports failures itself. To stop this payment before it is submitted, cancel the payment.' : null;
    case 'reschedule_payment':
    case 'cancel_payment':
      if (ctx.payment?.status === 'processing') return PROCESSING;
      return ['queued', 'on_hold'].includes(ctx.payment?.status) ? null : 'There is no scheduled payment to change.';
    case 'reverse_approval':
      return ctx.payment?.status === 'processing' ? PROCESSING : null;
    case 'reopen':
      if (ctx.payment?.status === 'processing') return PROCESSING;
      // Money that has actually gone out (or been recorded as paid) is never
      // undone by this action: a recovery must be opened instead, so nobody
      // can claim an external payment was reversed when it was not.
      return ctx.payment?.status === 'paid' ? 'This invoice has already been paid. Start a recovery instead; reopening never claims a payment was reversed.' : null;
    default:
      return null;
  }
}

// Everything the dashboard needs to draw the action buttons for one invoice.
export function allowedActions(invoice, ctx = {}) {
  const exceptions = failedChecks(invoice).length > 0;
  const trusted = isTrustedActor(ctx.actor);
  // Segregation of duties, as assertAction applies it: whoever approved it may not pay it.
  const samePerson = trusted && ctx.policy?.segregateDuties && approvedBySamePerson(invoice.approval, String(ctx.actor.id), String(ctx.actor.name || '').trim());
  return Object.entries(ACTIONS)
    .filter(([, a]) => a.from.includes(invoice.status))
    .map(([id, a]) => {
      const reason = blockedReason(invoice, id, ctx);
      const duties = samePerson && a.role === 'payer';
      return {
        id,
        label: id === 'approve' && exceptions ? 'Approve with exceptions' : a.label,
        enabled: !reason,
        reason: reason || (duties ? SAME_PERSON_PAYS : null),
        noteRequired: a.note === 'required' || (a.note === 'if_exceptions' && exceptions),
        confirm: Boolean(a.confirm),
        role: a.role,
        // Whether the signed-in person may take it: holds the role and, with segregation of
        // duties on, did not approve the invoice (payer actions). No authenticated actor: not permitted.
        permitted: trusted ? effectiveRoles(ctx.actor.roles).includes(a.role) && !duties : false,
        ...(duties ? { blockedBy: 'segregation_of_duties' } : {}),
      };
    })
    .filter((x) => x.enabled || ['approve', 'approve_received', 'clear_duplicate', 'reopen', 'reverse_approval', 'cancel_payment', 'reschedule_payment'].includes(x.id));
}

/**
 * Check a person may take an action, before anything is changed.
 * Throws ActionError with a message that can be shown to the user.
 *
 * ctx.actor = { id, name, roles }: an AUTHENTICATED actor (auth/roles.js), built
 * from the signed-in session or as a named system actor. Without one, nothing
 * is allowed: there is no fallback to a typed name or to name lists.
 */
export function assertAction(invoice, actionId, input, ctx = {}) {
  const a = ACTIONS[actionId];
  if (!a) throw new ActionError(400, 'Unknown action.');
  const problem = actorProblem(ctx.actor);
  if (problem) throw new ActionError(problem.status, problem.message);
  if (isAgent(ctx.actor) && !AGENT_MAY.includes(actionId)) throw new ActionError(403, AGENT_NEVER);
  const who = String(ctx.actor.name).trim();
  const actorId = String(ctx.actor.id);
  if (!effectiveRoles(ctx.actor.roles).includes(a.role)) throw new ActionError(403, `You need the ${a.role} role to ${a.label.toLowerCase()}.`);
  if (ctx.policy?.segregateDuties && a.role === 'payer' && approvedBySamePerson(invoice.approval, actorId, who)) {
    throw new ActionError(403, SAME_PERSON_PAYS);
  }
  const reason = blockedReason(invoice, actionId, ctx);
  if (reason) throw new ActionError(409, reason);
  const note = String(input.note || '').trim();
  const exceptions = failedChecks(invoice).length > 0;
  if (!note && (a.note === 'required' || (a.note === 'if_exceptions' && exceptions))) {
    throw new ActionError(400, exceptions && a.note === 'if_exceptions' ? 'Add a note explaining why you are approving despite the exceptions.' : 'Add a note with the reason.');
  }
  if (a.to && !canTransition(invoice.status, a.to)) throw new ActionError(409, `An invoice cannot move from ${STATUS_LABEL[invoice.status]} to ${STATUS_LABEL[a.to]}.`);
  return { who: who.slice(0, 120), actorId, note: note.slice(0, 1000), action: a };
}
