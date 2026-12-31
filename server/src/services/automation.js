// What the agent does on its own, so that the only person step for a valid
// invoice is the approver's Approve. Each automation is an administrator's
// switch in Settings (services/policySettings.js, on by default):
//
//   autoSchedulePayments  after an approval: schedule the payment by EFT for the next
//                         payment slot, if the supplier's bank details are verified and the
//                         simulated account has the cash after everything already scheduled.
//                         Otherwise "Payments the agent couldn't schedule" (administrators).
//   autoRejectDuplicates  same supplier and invoice number, or the same document, as a live
//                         invoice received earlier: rejected, with a link to the original.
//   autoSupplierQueries   wrong GST, billed more than delivered, a price above the order, or a
//                         delivery slip already billed in full by another invoice: the supplier
//                         is emailed at the address on file and the invoice put On Hold. One email
//                         per invoice per problem; one reminder after 5 business days without a
//                         reply; 5 business days after that, a person takes over (Needs Review).
//   autoRecheck           a delivery slip or purchase order recorded (services/receipts.js): the
//                         waiting invoices for it are checked again; all passing, Ready to approve.
//   autoRejectUnmatched   no known supplier and no purchase order: rejected. Emailed in: one short
//                         reply to the sender (no invoice details), at most one a day per sender.
//
// The limits, in code:
// - It acts as one account, "Agent" (AGENT below), through the same actions as people
//   (invoiceActions.js), so roles, compare-and-set, notes, the bank checks and the audit
//   trail all apply. lifecycle.js lets that account reject, hold, process again and
//   schedule a payment only: it never approves, clears a duplicate, reopens or reverses.
// - It never changes bank details, and never emails an address that is not the supplier's
//   on file (the one reply to an unmatched sender is the only exception, and says nothing
//   about the invoice).
// - It leaves to people what a rule can't decide: an invoice read by the rules reader because
//   the AI reader failed, read from an image, or read with less than the minimum confidence
//   (only an identical document is still rejected as a duplicate); one a person reopened,
//   cleared or held; a look-alike that is not an exact duplicate; a supplier's reply.
// - Each thing it did is on the invoice ("Done by the agent: ...", automation.done) and in
//   the audit trail as done by "Agent" (action auto_<kind>), besides the action's own entry.

import { Invoice, Payment, SupplierDispute, VendorQuery, OutboxMessage, AuditEvent, PurchaseOrder, IngestionSource } from '../models/index.js';
import { AGENT_ID, AWAITING_DECISION, failedChecks, ActionError } from '../agent/finance/lifecycle.js';
import { systemActor } from '../auth/roles.js';
import { failedVariances } from '../agent/finance/disputeFacts.js';
import { beneficiaryBlock } from '../agent/finance/beneficiary.js';
import { resolvePurchaseOrder } from '../agent/finance/matching.js';
import { fmtMoney } from '../agent/finance/validation.js';
import { todayIso } from '../agent/finance/due.js';
import { stampIso } from '../clock.js';
import { config } from '../config.js';
import { sampleLedger } from '../integrations/sampleLedger.js';
import { recordAudit, HttpError } from './runs.js';
import { automationHooks, runAction, paymentCalendar } from './invoices.js';
import { supplierDisputes, emailDelivery, simBank } from './paymentSystem.js';
import { apReplyTo } from './supplierDisputes.js';

/** The agent's account. Its roles are limited further by lifecycle.js (AGENT_MAY). */
export const AGENT = systemActor({ id: AGENT_ID, name: 'Agent', roles: ['reviewer', 'approver', 'payer'] });
export const SIGNED_AS = 'Accounts Payable';
export const REMINDER_AFTER_BUSINESS_DAYS = 5;

// Duplicate signals that are the same invoice for certain (duplicates.js). The others
// (same total and date; same number and total from another supplier) wait for a person.
const EXACT = ['same supplier and invoice number', 'identical document'];
const INACTIVE = ['rejected', 'cancelled', 'failed'];
// How it was read decides whether a rule may act on it: read by the rules reader because the AI
// reader failed, read from an image, maybe not an invoice, or read with less confidence than the
// policy's minimum. Then a person checks the reading first; only an identical document (which
// does not depend on the reading) is still rejected as a duplicate.
const UNTRUSTED_READING = ['ai_reader_unavailable', 'read_from_image', 'not_an_invoice', 'reader_confidence'];
const SAME_DOCUMENT = ['identical document'];

export const KIND_LABEL = Object.freeze({
  scheduled: 'Payment scheduled',
  schedule_blocked: 'Payment not scheduled',
  above_limit: 'Left for a payer',
  duplicate_rejected: 'Rejected as a duplicate',
  supplier_emailed: 'Supplier emailed',
  reminder_sent: 'Reminder sent',
  escalated: 'Handed to a person',
  released: 'Ready to approve after a re-check',
  rechecked: 'Checked again',
  unmatched_rejected: 'Rejected: no supplier or purchase order',
  sender_replied: 'Sender asked for the PO number',
  reread: 'Read again with the AI',
  reread_gave_up: 'AI reader stayed unavailable',
  steps_gave_up: 'Could not finish on its own',
});

const PROBLEM_TEXT = {
  gst: 'GST charged wrongly',
  quantity: 'billed for more than was delivered',
  price: 'a price above the purchase order',
  slip_billed: 'a delivery slip already billed by another invoice',
};
const VARIANCE_PROBLEM = { tax_charged: 'gst', quantity_match: 'quantity', price_match: 'price' };

const policy = () => config.policy;
const addDaysIso = (iso, k) => new Date(Date.parse(`${iso}T00:00:00Z`) + k * 86400000).toISOString().slice(0, 10);
const joinWords = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** Business days from one instant's date to another's (the first day not counted). */
export function businessDaysBetween(from, to, calendar = paymentCalendar) {
  let d = todayIso(new Date(from));
  const end = todayIso(new Date(to));
  let n = 0;
  for (let i = 0; i < 400 && d < end; i += 1) {
    d = addDaysIso(d, 1);
    if (calendar.isBusinessDay(d)) n += 1;
  }
  return n;
}

/** The address in "Name <address>", or the bare address; null if there is none. */
export function senderAddress(from) {
  const s = String(from ?? '').trim();
  const m = s.match(/<([^<>\s]+@[^<>\s]+)>/) || s.match(/^([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)$/);
  return m ? m[1].toLowerCase() : null;
}
// Never reply to these: they are not people, and a reply could start a mail loop.
const NO_REPLY = /(^|[^a-z])(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?)([^a-z]|$)/i;

/** Record one thing the agent did: on the invoice ("Done by the agent: ...") and in the audit trail. */
export async function done(invoice, kind, text, { link = null, set = {}, from = null, to = null } = {}) {
  const entry = { kind, label: KIND_LABEL[kind] || kind, text, at: stampIso(), ...(link ? { link } : {}) };
  await Invoice.updateOne({ _id: invoice._id }, { $push: { 'automation.done': entry }, ...(Object.keys(set).length ? { $set: set } : {}) });
  await recordAudit({ subjectKind: 'invoice', subjectId: invoice._id, actor: AGENT.name, actorId: AGENT_ID, action: `auto_${kind}`, from, to, detail: text });
  return entry;
}

// The automation hooks start from an object without the automation field when it is null.
export const ensureAutomation = (id) => Invoice.updateOne({ _id: id, automation: null }, { $set: { automation: { done: [], queried: [] } } });

const failedIds = (inv) => failedChecks(inv).map((c) => c.id);
const money = (inv, n) => fmtMoney(n, inv.extracted?.currency || 'AUD');

// ---------------------------------------------------------------- after the agent's checks

/** The earlier live invoice this one is certainly a copy of, or null. `signals`: the ones that count. */
function exactOriginal(inv, signals = EXACT) {
  if (!failedIds(inv).includes('duplicate')) return null;
  return (inv.match?.duplicates || []).find((c) => !INACTIVE.includes(c.status) && (c.signals || []).some((s) => signals.includes(s))) || null;
}

/** Lines whose delivery was already billed in full by earlier invoices (the "slip already billed" case). */
function slipAlreadyBilled(inv) {
  if (!failedIds(inv).includes('quantity_match')) return [];
  return (inv.lineMatches || []).filter((l) => l.onPo && Number(l.qtyReceived) > 0 && (l.qtyInvoicedBefore || 0) >= l.qtyReceived && Number(l.qtyInvoiced) > 0);
}

async function rejectAsDuplicate(inv, original) {
  const signals = (original.signals || []).filter((s) => EXACT.includes(s)).join(' and ');
  const text = `Rejected as a duplicate of invoice ${original.invoiceNumber || '(no number)'} (${signals}). The original is kept; an approver can reopen this one if it is not a copy.`;
  await runAction(inv._id, 'reject', { note: text }, AGENT);
  await done(inv, 'duplicate_rejected', text, {
    link: { invoiceId: String(original.id), invoiceNumber: original.invoiceNumber || null },
    set: { 'automation.duplicateOf': { id: String(original.id), invoiceNumber: original.invoiceNumber || null } },
    from: inv.status,
    to: 'rejected',
  });
}

async function rejectUnmatched(inv) {
  const text =
    'Rejected: neither a known supplier nor a purchase order on file matches this invoice. An administrator can reopen it (for example once the supplier or purchase order is set up).';
  await runAction(inv._id, 'reject', { note: text }, AGENT);
  await done(inv, 'unmatched_rejected', text, { from: inv.status, to: 'rejected' });
  if (inv.source?.kind === 'email') await replyToSender(inv);
}

/** One short reply to whoever emailed an unmatched invoice. Nothing about the invoice; one a day per sender. */
async function replyToSender(inv) {
  const to = senderAddress(inv.source?.email?.from);
  const mailbox = await IngestionSource.findOne({ status: 'connected' }).select('account').lean();
  const ours = [mailbox?.account, config.supplierEmail.replyTo].filter(Boolean).map((a) => String(a).toLowerCase());
  if (!to || NO_REPLY.test(to) || ours.includes(to)) {
    await done(inv, 'sender_replied', `No reply sent: ${to ? `${to} is not a person's address` : 'the sender’s address could not be read'}.`);
    return;
  }
  const day = todayIso();
  const dedupKey = `unmatched-reply:${to}:${day}`;
  if (await OutboxMessage.exists({ dedupKey })) {
    await done(inv, 'sender_replied', `No reply sent: ${to} already had one today.`);
    return;
  }
  const subject = 'We could not match your invoice to a purchase order';
  const text = [
    'Hello,',
    '',
    'We received an invoice from this address but could not find a matching purchase order. Please resend it quoting your purchase order number.',
    '',
    'Kind regards,',
    SIGNED_AS,
    ...(config.companyName ? [config.companyName] : []),
  ].join('\n');
  // Claimed before sending, so two imports at once send one reply.
  let claimed;
  try {
    claimed = await OutboxMessage.create({
      kind: 'unmatched_reply',
      invoiceId: inv._id,
      dedupKey,
      to,
      subject,
      body: text,
      status: 'sending',
      sentBy: AGENT.name,
      sentById: AGENT_ID,
    });
  } catch (err) {
    if (err?.code === 11000) return;
    throw err;
  }
  let result;
  try {
    result = await emailDelivery.deliver({ to, subject, text, replyTo: await apReplyTo(config.supplierEmail.replyTo) });
  } catch (err) {
    await OutboxMessage.updateOne({ _id: claimed._id }, { $set: { status: 'held', delivery: { error: String(err?.message || err).slice(0, 300) } } });
    await done(inv, 'sender_replied', `The reply to ${to} could not be sent: ${err?.message || 'unknown error'}.`);
    return;
  }
  await OutboxMessage.updateOne({ _id: claimed._id }, { $set: { status: 'sent', sentAt: new Date(), delivery: result } });
  await done(
    inv,
    'sender_replied',
    `Replied to ${to}: no matching purchase order was found; please resend quoting the PO number.${result.mode === 'live' ? '' : ' (Not emailed: kept in the simulated outbox or sent to the test recipient.)'}`,
    {
      link: { outboxMessageId: String(claimed._id) },
    },
  );
}

/** The query email for the "slip already billed" case: which invoice applies? Code-written. */
async function slipTemplate(inv, lines) {
  const others = await Invoice.find({ matchedPo: inv.matchedPo, _id: { $ne: inv._id }, createdAt: { $lt: inv.createdAt }, status: { $nin: INACTIVE } })
    .select('extracted.invoiceNumber')
    .lean();
  const numbers = [...new Set(others.map((o) => o.extracted?.invoiceNumber).filter(Boolean))];
  const items = lines.map((l) => l.poDescription || l.description || l.sku || 'item');
  const n = inv.extracted?.invoiceNumber || '(no number)';
  return {
    subject: `Invoice ${n}: which invoice applies to purchase order ${inv.matchedPo}?`,
    body: [
      `We received your invoice ${n} for purchase order ${inv.matchedPo}. The goods we have received on that order (${joinWords(items)}) have already been billed in full${numbers.length ? ` by invoice ${joinWords(numbers)}` : ''}.`,
      'Please let us know which invoice applies. If this invoice is a copy or was sent by mistake, please confirm or send a credit note. If it is for another delivery, please send us the delivery slip for it.',
      'We have put this invoice on hold until we hear from you.',
    ].join('\n\n'),
  };
}

async function emailSupplier(inv) {
  const slip = slipAlreadyBilled(inv);
  const problems = slip.length
    ? ['slip_billed']
    : [
        ...new Set(
          failedVariances(inv)
            .map((id) => VARIANCE_PROBLEM[id])
            .filter(Boolean),
        ),
      ];
  if (!problems.length) return;
  const asked = inv.automation?.queried || [];
  const fresh = problems.filter((p) => !asked.includes(p));
  if (!fresh.length) return; // never a second email about the same problem
  // A query is already open: a person has it. Unless it is the agent's own, from an attempt that was
  // cut off: then it goes on from there (sends its draft, or records the email it did send).
  let open = await SupplierDispute.findOne({ invoiceId: inv._id, open: true }).lean();
  if (open && (!open.byAgent || open.draft?.editedBy)) return;
  if (open?.status === 'sending') {
    if (emailDelivery.mode !== 'simulated_outbox') {
      // It may have gone out: never risk a second email.
      await Invoice.updateOne({ _id: inv._id }, { $addToSet: { 'automation.queried': { $each: fresh } } });
      await done(inv, 'supplier_emailed', `Did not email the supplier for certain: sending to ${open.to} was interrupted, so it may or may not have arrived. A person checks it.`);
      return;
    }
    await SupplierDispute.updateOne({ _id: open._id, status: 'sending' }, { $set: { status: 'draft' } });
    open = { ...open, status: 'draft' };
  }
  let dispute = open;
  try {
    if (!dispute) ({ dispute } = await supplierDisputes.draftDispute(inv._id, AGENT, { problems: fresh, ...(slip.length ? { template: await slipTemplate(inv, slip) } : {}) }));
    if (dispute.status !== 'sent') dispute = await supplierDisputes.sendDispute(dispute._id, AGENT, { signAs: SIGNED_AS });
  } catch (err) {
    // Nothing to ask for, or no address on file: a person decides. Recorded once, like an email.
    if (err instanceof HttpError && err.status === 409) {
      await Invoice.updateOne({ _id: inv._id }, { $addToSet: { 'automation.queried': { $each: fresh } } });
      await done(inv, 'supplier_emailed', `Did not email the supplier: ${err.message} A person decides what to ask.`);
      return;
    }
    throw err;
  }
  const what = joinWords(fresh.map((p) => PROBLEM_TEXT[p]));
  const reason = `The agent emailed the supplier about ${what} and is waiting for their reply.`;
  // On Hold with the reason: from Ready to approve or Needs Review by the hold action; already
  // On Hold (where the agent left it), the reason is recorded on it in the same compare-and-set way.
  const now = await Invoice.findById(inv._id).select('status').lean();
  if (['under_review', 'needs_review'].includes(now?.status)) await runAction(inv._id, 'hold', { note: reason }, AGENT);
  else if (now?.status === 'on_hold') {
    await sampleLedger.claimInvoice(
      String(inv._id),
      'on_hold',
      { hold: { decidedBy: AGENT.name, decidedById: AGENT_ID, note: reason, decidedAt: stampIso() } },
      { actor: AGENT.name, actorId: AGENT_ID, action: 'hold', from: 'on_hold', to: 'on_hold', reason },
    );
  }
  const where =
    dispute.delivery?.mode === 'live'
      ? dispute.to
      : `${dispute.to} (not emailed: ${dispute.delivery?.mode === 'test_recipient' ? 'sent to the test recipient' : 'kept in the simulated outbox'})`;
  await done(inv, 'supplier_emailed', `Emailed ${where} about ${what}. On hold until they reply; one reminder after ${REMINDER_AFTER_BUSINESS_DAYS} business days.`, {
    link: { disputeId: String(dispute._id), outboxMessageId: dispute.outboxMessageId ? String(dispute.outboxMessageId) : null },
    set: { 'automation.queried': [...new Set([...asked, ...fresh])] },
    from: now?.status || inv.status,
    to: 'on_hold',
  });
}

/** After the agent's checks (processInvoice): duplicates, unmatched, then supplier emails. */
export async function afterAgent(id) {
  const p = policy();
  if (!p.autoRejectDuplicates && !p.autoRejectUnmatched && !p.autoSupplierQueries) return;
  let inv = await Invoice.findById(id).lean();
  if (!inv || !AWAITING_DECISION.includes(inv.status)) return;
  const failed = failedIds(inv);
  // Not certain how it was read: a person checks the reading (only an identical document is still a duplicate).
  const trusted = !failed.some((c) => UNTRUSTED_READING.includes(c));
  // A person's own call on this invoice stands: reopened after a rejection, cleared as not a duplicate.
  const personDecided = Boolean(inv.reopened);
  const original =
    p.autoRejectDuplicates && !personDecided && !inv.duplicateCleared && !failed.includes('not_an_invoice') ? exactOriginal(inv, trusted ? EXACT : SAME_DOCUMENT) : null;
  if (!original && !trusted) return;
  await ensureAutomation(id);
  inv = await Invoice.findById(id).lean();

  if (original) return rejectAsDuplicate(inv, original);
  if (p.autoRejectUnmatched && !personDecided && failed.includes('unmatched')) return rejectUnmatched(inv);
  // A look-alike that is not certain waits for a person, and nothing is asked of the supplier meanwhile.
  if (p.autoSupplierQueries && !failed.includes('duplicate') && !(inv.hold && inv.hold.decidedById !== AGENT_ID)) await emailSupplier(inv);
}

// ---------------------------------------------------------------- after an approval

/** Why the agent cannot schedule this approved invoice's payment, as { code, reason }, or null. */
export async function scheduleProblem(inv, amount) {
  const currency = inv.extracted?.currency || 'AUD';
  if (currency !== 'AUD') return { code: 'currency', reason: `The simulated bank pays AUD only; this invoice is in ${currency}. A payer pays it by Cheque or Other.` };
  const { vendor, pending } = await sampleLedger.beneficiaryFor(inv.supplier?.abn || inv.extracted?.abn);
  const block = beneficiaryBlock(vendor, pending, 'EFT');
  if (block) return { code: 'bank_details', reason: `No verified bank details: ${block}` };
  const account = await simBank.accountView();
  const queued = await Payment.find({ route: 'bank', status: 'queued' }).select('amount').lean();
  const scheduled = Math.round(queued.reduce((s, q) => s + (Number(q.amount) || 0), 0) * 100) / 100;
  const free = Math.round((account.available - scheduled) * 100) / 100;
  if (free < amount) {
    return {
      code: 'cash',
      reason: `Not enough cash: ${money(inv, account.available)} available, ${money(inv, scheduled)} already scheduled, so ${money(inv, Math.max(0, free))} left for this ${money(inv, amount)} payment.`,
    };
  }
  return null;
}

/**
 * Over the automatic payment limit (Settings, autoScheduleMaxAmount, AUD): { code, reason } or null.
 * An amount equal to the limit is still scheduled; one with no readable amount is left for a payer.
 */
export function aboveLimit(amount, limit = policy().autoScheduleMaxAmount) {
  const max = Number.isFinite(limit) ? limit : 5000;
  const shown = `AUD ${max.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (!Number.isFinite(amount)) return { code: 'above_limit', reason: `Above the automatic payment limit (${shown}): the amount could not be read.` };
  return amount > max ? { code: 'above_limit', reason: `Above the automatic payment limit (${shown}).` } : null;
}

/** After a person's approval: schedule the payment by EFT for the next slot, or say why not. */
export async function afterApproval(id) {
  if (!policy().autoSchedulePayments) return;
  const inv = await Invoice.findById(id).lean();
  if (!inv || inv.status !== 'approved') return;
  if (await Payment.exists({ invoiceId: inv._id, status: { $in: ['queued', 'processing', 'paid'] } })) return;
  await ensureAutomation(id);
  const amount = Number.isFinite(inv.approval?.amount) ? inv.approval.amount : inv.extracted?.total;
  // The limit is in AUD; another currency is not paid by the simulated bank at all (scheduleProblem says so).
  const limit = (inv.extracted?.currency || 'AUD') === 'AUD' ? aboveLimit(amount) : null;
  if (limit)
    return done(inv, 'above_limit', `Payment not scheduled by the agent. ${limit.reason} It is in the payer’s Payments to schedule.`, {
      set: { 'automation.scheduleProblem': { ...limit, at: stampIso() } },
    });
  const problem = await scheduleProblem(inv, amount);
  const blocked = async (p) =>
    done(inv, 'schedule_blocked', `Payment not scheduled. ${p.reason} It is listed under "Payments the agent couldn’t schedule" for a person.`, {
      set: { 'automation.scheduleProblem': { ...p, at: stampIso() } },
    });
  if (problem) return blocked(problem);
  const slot = paymentCalendar.nextSlot(new Date());
  try {
    await runAction(inv._id, 'schedule_payment', { method: 'EFT', scheduledFor: slot.date, scheduledTime: slot.time, note: 'Scheduled by the agent after approval.' }, AGENT);
  } catch (err) {
    if (err instanceof ActionError) return blocked({ code: 'refused', reason: err.message });
    throw err;
  }
  await done(
    inv,
    'scheduled',
    `Payment of ${money(inv, amount)} scheduled by EFT for ${slot.date} at ${slot.time} (${paymentCalendar.timeZone}), the next payment slot. A payer can cancel or reschedule it until the bank run sends it.`,
    { set: { 'automation.scheduleProblem': null }, from: 'approved', to: 'payment_pending' },
  );
}

// ---------------------------------------------------------------- a delivery slip or PO arrives

/**
 * A delivery slip or purchase order was recorded for `poNumber`: check again the invoices
 * waiting for it (On Hold or Needs Review, matched to it or quoting it). Not one a person
 * put on hold, or asked a corrected invoice for: that is their call. Returns what happened.
 */
export async function recheckFor(poNumber, what = 'A delivery slip') {
  if (!policy().autoRecheck) return [];
  const purchaseOrders = await PurchaseOrder.find().lean();
  const waiting = await Invoice.find({ status: { $in: ['on_hold', 'needs_review'] } }).lean();
  const affected = waiting.filter(
    (inv) => inv.matchedPo === poNumber || (!inv.matchedPo && resolvePurchaseOrder(inv.extracted?.poNumber, purchaseOrders).po?.poNumber === poNumber),
  );
  const results = [];
  for (const inv of affected) {
    if ((inv.hold && inv.hold.decidedById !== AGENT_ID) || inv.correction) continue;
    await ensureAutomation(inv._id);
    const before = new Set(failedIds(inv));
    try {
      await runAction(inv._id, 'rerun', { note: `${what} for ${poNumber} was recorded.` }, AGENT);
    } catch (err) {
      if (err instanceof ActionError) continue; // it changed meanwhile: whoever changed it decides
      throw err;
    }
    const after = await Invoice.findById(inv._id).lean();
    const now = new Set(failedIds(after));
    const cleared = [...before].filter((c) => !now.has(c));
    const changes = [
      cleared.length ? `cleared: ${cleared.join(', ')}` : null,
      [...now].filter((c) => !before.has(c)).length ? `new: ${[...now].filter((c) => !before.has(c)).join(', ')}` : null,
    ]
      .filter(Boolean)
      .join('; ');
    const ready = after.status === 'under_review';
    const text = ready
      ? `${what} for ${poNumber} was recorded, so the agent checked it again: every check passes now (${changes || 'nothing else changed'}). Ready to approve; a person approves it.`
      : `${what} for ${poNumber} was recorded, so the agent checked it again (${changes || 'no check changed'}). It still needs a person.`;
    await done(after, ready ? 'released' : 'rechecked', text, { from: inv.status, to: after.status });
    results.push({ invoiceId: String(inv._id), invoiceNumber: inv.extracted?.invoiceNumber || null, from: inv.status, to: after.status, ready });
  }
  return results;
}

// ---------------------------------------------------------------- the daily tick: reminders

async function supplierReplied(d, since) {
  return VendorQuery.exists({ createdAt: { $gt: since }, matchedInvoices: { $elemMatch: { invoiceNumber: d.invoiceNumber, belongsToSender: true } } });
}

/**
 * For each query the agent sent and nobody resolved: no reply after 5 business days, one
 * reminder; none 5 business days after that, the invoice goes to a person (Needs Review).
 */
export async function tick({ now = new Date() } = {}) {
  const out = { reminders: 0, escalated: 0 };
  if (!policy().autoSupplierQueries) return out;
  const open = await SupplierDispute.find({ byAgent: true, status: 'sent', escalated: null }).lean();
  for (const d of open) {
    if (await supplierReplied(d, d.sentAt)) continue; // the reply is a person's to read
    const inv = await Invoice.findById(d.invoiceId).lean();
    // A person already moved the invoice on (approved, rejected, ...): the query is theirs now.
    if (!inv || inv.status !== 'on_hold') continue;
    if (!d.reminder && businessDaysBetween(d.sentAt, now) >= REMINDER_AFTER_BUSINESS_DAYS) {
      try {
        await supplierDisputes.sendReminder(d._id, AGENT, {
          signAs: SIGNED_AS,
          at: now,
          intro: `We wrote to you on ${todayIso(new Date(d.sentAt))} about invoice ${d.invoiceNumber || '(no number)'} and have not had a reply yet. The invoice stays on hold until we hear from you.`,
        });
      } catch (err) {
        if (err instanceof HttpError && err.status === 409) continue;
        throw err;
      }
      await done(inv, 'reminder_sent', `No reply from the supplier after ${REMINDER_AFTER_BUSINESS_DAYS} business days, so the agent sent one reminder to ${d.to}.`);
      out.reminders += 1;
    } else if (d.reminder?.sentAt && businessDaysBetween(d.reminder.sentAt, now) >= REMINDER_AFTER_BUSINESS_DAYS) {
      const reason = `No reply from the supplier ${REMINDER_AFTER_BUSINESS_DAYS} business days after the reminder: a person takes over.`;
      const claimed = await SupplierDispute.findOneAndUpdate({ _id: d._id, escalated: null }, { $set: { escalated: { at: new Date(), reason } } }, { new: true });
      if (!claimed) continue;
      const moved = await sampleLedger.claimInvoice(
        String(inv._id),
        'on_hold',
        { status: 'needs_review' },
        { actor: AGENT.name, actorId: AGENT_ID, action: 'escalated', from: 'on_hold', to: 'needs_review', reason },
      );
      await done(inv, 'escalated', reason, { from: 'on_hold', to: moved ? 'needs_review' : 'on_hold' });
      out.escalated += 1;
    }
  }
  return out;
}

// ---------------------------------------------------------------- what administrators see

const COUNTED = {
  auto_scheduled: 'scheduled',
  auto_duplicate_rejected: 'duplicates',
  auto_supplier_emailed: 'emailed',
  auto_released: 'released',
  auto_unmatched_rejected: 'unmatched',
};

/** "Handled by the agent today": counts of what it did, from the audit trail (today in TIME_ZONE). */
export async function handledToday(now = new Date()) {
  const today = todayIso(now);
  const events = await AuditEvent.find({ actorId: AGENT_ID, action: { $in: Object.keys(COUNTED) }, at: { $gte: new Date(now.getTime() - 36 * 3600 * 1000) } })
    .select('action at detail')
    .lean();
  const counts = { scheduled: 0, duplicates: 0, emailed: 0, released: 0, unmatched: 0 };
  // "Did not email the supplier" is recorded too, but is not an email.
  for (const e of events)
    if (todayIso(new Date(e.at)) === today && !(e.action === 'auto_supplier_emailed' && /^Did not email/.test(e.detail || ''))) counts[COUNTED[e.action]] += 1;
  return { date: today, ...counts };
}

/** "Payments the agent couldn't schedule": approved, no payment, with the agent's reason. */
export async function unscheduledPayments() {
  // Above the automatic payment limit is not a problem: those go to the payer's run as usual.
  const docs = await Invoice.find({ status: 'approved', 'automation.scheduleProblem': { $ne: null }, 'automation.scheduleProblem.code': { $ne: 'above_limit' } })
    .select('extracted.invoiceNumber extracted.vendorName extracted.total extracted.currency approval.amount automation.scheduleProblem')
    .sort({ updatedAt: -1 })
    .limit(50)
    .lean();
  return docs.map((d) => ({
    id: String(d._id),
    invoiceNumber: d.extracted?.invoiceNumber ?? null,
    supplier: d.extracted?.vendorName ?? null,
    amount: Number.isFinite(d.approval?.amount) ? d.approval.amount : (d.extracted?.total ?? null),
    currency: d.extracted?.currency || 'AUD',
    code: d.automation.scheduleProblem.code,
    reason: d.automation.scheduleProblem.reason,
  }));
}

/** The switches' values now, for the dashboard and the status endpoint. */
export const automationSettings = () => ({
  autoSchedulePayments: policy().autoSchedulePayments,
  autoRejectDuplicates: policy().autoRejectDuplicates,
  autoSupplierQueries: policy().autoSupplierQueries,
  autoRecheck: policy().autoRecheck,
  autoRejectUnmatched: policy().autoRejectUnmatched,
  autoScheduleMaxAmount: policy().autoScheduleMaxAmount,
});

automationHooks.afterAgent = afterAgent;
automationHooks.afterApproval = afterApproval;
