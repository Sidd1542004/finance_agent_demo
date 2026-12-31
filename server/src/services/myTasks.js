// "What needs you today" (GET /api/my-tasks): the signed-in person's work,
// for their roles only, built from the existing records and rules. Nothing
// here decides anything: what a person may do comes from the lifecycle's own
// allowedActions (agent/finance/lifecycle.js) and segregation of duties
// (approvedBySamePerson), the cash figures from payablesSummary (due.js).
//
//   tasks     per task type the person can act on: { count, ids } (ids ordered, most urgent first)
//     invoices          awaiting a decision, with an action this person may take now
//     payments          approved, no payment yet, and this person may schedule it
//                       (not one they approved themselves when duties are segregated)
//     supplierEmails    supplier emails waiting for a person (reviewer)
//     supplierQueries   our open queries to suppliers about a variance (reviewer, approver, admin)
//     bankChanges       bank-detail changes waiting for approval, not proposed by this person (approver, admin)
//     bankLines         bank statement lines waiting for a decision (payer)
//   briefing  overdue amount and the cash needed in the next 7 days, in words (code-built)
//   month     invoices the agent checked in the latest month with invoices, problems
//             caught by type with their invoices' value, and an ESTIMATE of the hours saved
//             (6 minutes per invoice, labelled as an estimate)

import { ROLES, Invoice, Payment, VendorQuery, BankStatement, BeneficiaryChange, SupplierDispute, AgentRun } from '../models/index.js';
import { allowedActions, approvedBySamePerson, AWAITING_DECISION, readerState } from '../agent/finance/lifecycle.js';
import { receivedOnly } from '../agent/finance/rules.js';
import { monthOf } from '../agent/finance/reportFigures.js';
import { effectiveRoles } from '../auth/roles.js';
import { config } from '../config.js';
import { getPayables } from './invoices.js';
import { requireActor } from './actor.js';
import { handledToday, unscheduledPayments } from './automation.js';

export const MINUTES_SAVED_PER_INVOICE = 6;
const OPEN_LINE = ['suggested', 'exception', 'unmatched'];
const DECISIONS = ['approve', 'approve_received', 'reject', 'hold', 'request_correction', 'edit_fields', 'link_po', 'rerun', 'clear_duplicate'];
const URGENCY = { received: -1, needs_review: 0, on_hold: 1, under_review: 2, failed: 3 };

const money = (n) => `AUD ${Number(n || 0).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const task = (ids) => ({ count: ids.length, ids: ids.map(String) });
const dueOf = (i) => i.due?.date || i.extracted?.dueDate || '9999-12-31';

/** The person's tasks, briefing and the month's figures. Any signed-in role; each task only for the roles that act on it. */
export async function getMyTasks(actor) {
  requireActor(actor, ...ROLES);
  const roles = effectiveRoles(actor.roles);
  const has = (...r) => r.some((x) => roles.includes(x));
  const policy = config.policy;
  const tasks = {};

  // Invoices awaiting a decision where this person has an action they may take now,
  // and invoices stuck in Received that the agent never read (Process again).
  const waiting = await Invoice.find({ status: { $in: [...AWAITING_DECISION, 'received'] } }).lean();
  const received = waiting.filter((i) => i.status === 'received').map((i) => i._id);
  const read = new Set(received.length ? (await AgentRun.distinct('invoiceId', { invoiceId: { $in: received } })).map(String) : []);
  const payments = await Payment.find({ invoiceId: { $in: waiting.map((i) => i._id) } }).lean();
  const mine = waiting.filter((inv) => {
    const payment = payments.find((p) => String(p.invoiceId) === String(inv._id)) || null;
    const ctx = { payment, receivedOnly: receivedOnly(inv, policy.gstRatePct), policy, actor, ...readerState(inv, read.has(String(inv._id))) };
    return allowedActions(inv, ctx).some((a) => DECISIONS.includes(a.id) && a.enabled && a.permitted);
  });
  mine.sort((a, b) => (URGENCY[a.status] ?? 9) - (URGENCY[b.status] ?? 9) || dueOf(a).localeCompare(dueOf(b)));
  tasks.invoices = task(mine.map((i) => i._id));

  if (has('payer')) {
    // Approved and not yet scheduled. With segregation of duties, not one this person approved.
    const approved = await Invoice.find({ status: 'approved' }).select('status approval due extracted.dueDate').lean();
    const scheduled = new Set(
      (
        await Payment.find({ invoiceId: { $in: approved.map((i) => i._id) } })
          .select('invoiceId')
          .lean()
      ).map((p) => String(p.invoiceId)),
    );
    const ready = approved.filter((i) => !scheduled.has(String(i._id)) && !(policy.segregateDuties && approvedBySamePerson(i.approval, String(actor.id), actor.name)));
    ready.sort((a, b) => dueOf(a).localeCompare(dueOf(b)));
    tasks.payments = task(ready.map((i) => i._id));
    // Bank statement lines waiting for a decision.
    const statements = await BankStatement.find({ 'lines.status': { $in: OPEN_LINE } })
      .select('lines.status lines.n')
      .sort({ createdAt: -1 })
      .lean();
    const lines = statements.flatMap((s) => s.lines.filter((l) => OPEN_LINE.includes(l.status)).map((l) => `${s._id}:${l.n}`));
    tasks.bankLines = { count: lines.length, ids: lines, statementIds: [...new Set(statements.map((s) => String(s._id)))] };
  }
  if (has('reviewer')) {
    const emails = await VendorQuery.find({ status: 'needs_person' }).select('_id').sort({ createdAt: 1 }).lean();
    tasks.supplierEmails = task(emails.map((q) => q._id));
  }
  if (has('reviewer', 'approver', 'admin')) {
    const open = await SupplierDispute.find({ status: { $in: ['draft', 'sent'] } })
      .select('_id invoiceId status')
      .sort({ createdAt: 1 })
      .lean();
    tasks.supplierQueries = { ...task(open.map((d) => d._id)), invoiceIds: open.map((d) => String(d.invoiceId)), drafts: open.filter((d) => d.status === 'draft').length };
  }
  if (has('approver', 'admin')) {
    // Not the person's own proposals: someone else must approve a bank-detail change.
    const changes = await BeneficiaryChange.find({ status: 'pending', proposedById: { $ne: String(actor.id) } })
      .select('_id vendorAbn')
      .sort({ createdAt: 1 })
      .lean();
    tasks.bankChanges = task(changes.map((c) => c._id));
  }

  const payables = await getPayables();
  const month = await monthFigures();
  const dashboard = await dashboardFigures({ has, mine, payables, month });
  return { tasks, briefing: briefing(payables), month, dashboard, generatedAt: new Date().toISOString() };
}

/** Overdue and the cash needed in the next 7 days, in one or two sentences. */
function briefing(p) {
  const overdueAmount = Math.round(p.overdue.reduce((s, r) => s + (r.currency === 'AUD' && Number.isFinite(r.amount) ? r.amount : 0), 0) * 100) / 100;
  const parts = [];
  parts.push(p.overdue.length ? `${money(overdueAmount)} is overdue across ${plural(p.overdue.length, 'invoice')}.` : 'Nothing is overdue.');
  // payablesSummary's 7-day figures include what is already overdue: say so, never add them to the overdue amount.
  parts.push(
    p.cash.approvedDue7 > 0
      ? `Cash needed in the next 7 days for approved invoices, overdue ones included: ${money(p.cash.approvedDue7)}.`
      : 'No approved invoice needs paying in the next 7 days.',
  );
  if (p.cash.awaitingDecisionDue7 > 0) parts.push(`A further ${money(p.cash.awaitingDecisionDue7)} due by then is still waiting for a decision.`);
  return {
    text: parts.join(' '),
    overdueCount: p.overdue.length,
    overdueAmount,
    cashNext7: p.cash.approvedDue7,
    awaitingDecisionDue7: p.cash.awaitingDecisionDue7,
    today: p.today,
  };
}

// ----- the dashboard (Simple mode's "Command centre") -----

// What the agent found on one invoice, as a chip: ready (nothing found), check (a problem a
// person should look at) or suspicious (it may not be a genuine invoice from a known supplier).
const CHIPS = [
  ['not_an_invoice', 'May not be an invoice', 'suspicious'],
  ['duplicate', 'Possible duplicate', 'suspicious'],
  ['supplier_tax_id', 'Supplier ABN problem', 'suspicious'],
  ['supplier_known', 'Unknown supplier', 'suspicious'],
  ['quantity_match', 'Billed for more than delivered', 'check'],
  ['price_match', 'Price above the order', 'check'],
  ['delivery_slip', 'No delivery slip yet', 'check'],
  ['tax_charged', 'GST charged wrongly', 'check'],
  ['po_found', 'No purchase order', 'check'],
  ['arithmetic', "Amounts don't add up", 'check'],
  ['ai_reader_unavailable', 'Read by the rules reader', 'check'],
  ['reader_confidence', 'Check how it was read', 'check'],
  ['unmatched', 'Unmatched: no supplier or purchase order', 'check'],
  ['match_score', 'Match score below the threshold', 'check'],
];

/** The chip for one invoice: { label, tone, more } (more: how many other problems). */
export function foundChip(inv) {
  if (inv.status === 'received') return { label: 'Not read yet', tone: 'check', more: 0 };
  const ids = new Set(
    (inv.checks || [])
      .filter((c) => c.status === 'fail' || (c.status === 'unverified' && c.blocking))
      .map((c) => (c.status === 'unverified' && c.id === 'quantity_match' ? 'delivery_slip' : c.id)),
  );
  const found = CHIPS.filter(([id]) => ids.has(id));
  // The AI was busy: the agent reads it again shortly, so nobody needs to look yet (services/reread.js).
  if (ids.has('ai_reader_unavailable') && inv.reread?.stage !== 'act' && ['waiting', 'running'].includes(inv.reread?.status))
    return { label: 'Waiting to re-read with the AI', tone: 'check', more: 0 };
  if (ids.has('supplier_tax_id') && ids.has('supplier_known')) {
    const rest = found.filter(([id]) => !['supplier_tax_id', 'supplier_known'].includes(id));
    return { label: 'Unknown supplier, invalid ABN', tone: 'suspicious', more: rest.filter(([id]) => id !== 'match_score').length };
  }
  if (found.length) {
    const [, label, tone] = found[0];
    return { label, tone, more: found.slice(1).filter(([id]) => id !== 'match_score').length };
  }
  if (ids.size) return { label: 'A check needs a look', tone: 'check', more: ids.size - 1 };
  if (inv.status === 'on_hold') return { label: 'On hold', tone: 'check', more: 0 };
  return { label: 'Ready to approve', tone: 'ready', more: 0 };
}

const APPROVEDISH = ['approved', 'payment_pending', 'payment_processing', 'payment_failed'];
const roundCents = (n) => Math.round(n * 100) / 100;
const aud = (rows) => roundCents(rows.reduce((s, r) => s + (r.currency === 'AUD' && Number.isFinite(r.amount) ? r.amount : 0), 0));

/**
 * The figures and lists of the dashboard, from the same records and rules as the rest:
 *   overdue     AUD overdue, how many invoices, the oldest due date
 *   waiting     this person's invoices to decide: ready (nothing found) vs need a look
 *   problems    the month's problems caught: distinct invoices and their value, by type
 *   handled     invoices checked and the ESTIMATED hours saved (6 minutes each)
 *   decisions   this person's invoices to decide, in the queue's order, with what the agent found
 *   bank        unmatched bank statement lines (payers, approvers, administrators)
 *   payments7   approved invoices due in the next 7 days, overdue ones included (payers, approvers, administrators)
 *   agentToday  what the agent did on its own today (administrators)
 *   unscheduled approved invoices whose payment the agent could not schedule, with why (administrators)
 */
async function dashboardFigures({ has, mine, payables, month }) {
  const decisions = mine.map((inv) => ({
    id: String(inv._id),
    invoiceNumber: inv.extracted?.invoiceNumber ?? null,
    supplier: inv.extracted?.vendorName ?? null,
    amount: inv.extracted?.total ?? null,
    currency: inv.extracted?.currency || 'AUD',
    dueDate: dueOf(inv) === '9999-12-31' ? null : dueOf(inv),
    status: inv.status,
    found: foundChip(inv),
  }));
  const ready = decisions.filter((d) => d.found.tone === 'ready').length;
  const overdue = payables.overdue;
  const out = {
    overdue: {
      amount: aud(overdue),
      count: overdue.length,
      oldestDue:
        overdue
          .map((r) => r.dueDate)
          .filter(Boolean)
          .sort()[0] || null,
    },
    waiting: { count: decisions.length, ready, needLook: decisions.length - ready },
    problems: { invoices: month.problemTotal?.invoices || 0, value: month.problemTotal?.value || 0, byType: month.problems },
    handled: { checked: month.checked, hoursSavedEstimate: month.hoursSavedEstimate, minutesPerInvoice: month.minutesPerInvoice, from: month.from, to: month.to },
    decisions,
    bank: null,
    payments7: null,
    // Administrators: what the agent did on its own today, and the payments it could not schedule (services/automation.js).
    agentToday: null,
    unscheduled: null,
  };
  if (has('admin')) {
    out.agentToday = await handledToday();
    out.unscheduled = await unscheduledPayments();
  }
  if (has('payer', 'approver', 'admin')) {
    const statements = await BankStatement.find({ 'lines.status': { $in: OPEN_LINE } })
      .select('lines.status')
      .lean();
    out.bank = { unmatched: statements.reduce((n, s) => n + s.lines.filter((l) => OPEN_LINE.includes(l.status)).length, 0), statements: statements.length };
    const due7 = [...payables.overdue, ...payables.dueSoon].filter((r) => APPROVEDISH.includes(r.status) && r.dueDate && r.daysUntil <= 7);
    due7.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
    out.payments7 = {
      count: due7.length,
      total: aud(due7),
      items: due7.map((r) => ({
        id: String(r.id),
        invoiceNumber: r.invoiceNumber,
        supplier: r.vendorName,
        amount: r.amount,
        currency: r.currency,
        dueDate: r.dueDate,
        status: r.status,
      })),
    };
  }
  return out;
}

// Plain words for the problems the agent catches (by check id; delivery_slip: a
// quantity check that could not be confirmed because no delivery slip is recorded).
const PROBLEM = {
  quantity_match: 'Billed for more than was delivered',
  delivery_slip: 'No delivery slip yet',
  price_match: 'Price above the purchase order',
  tax_charged: 'GST charged wrongly',
  duplicate: 'Possible duplicate',
  po_found: 'No matching purchase order',
  supplier_known: 'Unknown supplier',
  supplier_tax_id: 'Supplier ABN problem',
  arithmetic: "Amounts don't add up",
  match_score: null, // a low score follows from the problems above
  reader_confidence: null, // how well it was read, not a problem with the invoice
  unmatched: null, // counted as its unknown supplier and missing purchase order
  not_an_invoice: null, // about the document, not a problem with an invoice
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** The 30 days, ending on an invoice received in the last 90, that hold the most invoices (the latest when tied). */
export function busiestMonth(dates, now = Date.now()) {
  const recent = dates.map((d) => new Date(d).getTime()).filter((t) => t >= now - 90 * DAY_MS && t <= now);
  let best = null;
  for (const end of recent) {
    const count = recent.filter((t) => t > end - 30 * DAY_MS && t <= end).length;
    if (!best || count > best.count || (count === best.count && end > best.end)) best = { end, count };
  }
  return best ? { from: new Date(best.end - 30 * DAY_MS), to: new Date(best.end) } : null;
}

/**
 * The busiest 30 days of the last 90 (by invoices received; on a live system
 * usually the latest month, on the demo month its own dates, even after a new
 * invoice is added): how many the agent checked, what it caught, and an
 * estimate of the time saved.
 */
async function monthFigures() {
  const all = await Invoice.find().select('createdAt checks.id checks.status checks.blocking extracted.total extracted.currency').lean();
  const window = busiestMonth(all.map((d) => d.createdAt));
  if (!window)
    return { from: null, to: null, checked: 0, problems: [], problemTotal: { invoices: 0, value: 0 }, hoursSavedEstimate: 0, minutesPerInvoice: MINUTES_SAVED_PER_INVOICE };
  const { from, to } = window;
  const inMonth = all.filter((d) => new Date(d.createdAt) > from && new Date(d.createdAt) <= to);
  const byType = new Map();
  const caught = { invoices: 0, value: 0 }; // distinct invoices with at least one problem
  for (const d of inMonth) {
    const found = new Set(
      (d.checks || []).filter((c) => c.status === 'fail' || (c.status === 'unverified' && c.blocking)).map((c) => (c.status === 'unverified' ? 'delivery_slip' : c.id)),
    );
    if ([...found].some((id) => PROBLEM[id] !== null)) {
      caught.invoices += 1;
      if ((d.extracted?.currency || 'AUD') === 'AUD' && Number.isFinite(d.extracted?.total)) caught.value = Math.round((caught.value + d.extracted.total) * 100) / 100;
    }
    for (const id of found) {
      if (PROBLEM[id] === null) continue;
      const row = byType.get(id) || { id, label: PROBLEM[id] || id.replace(/_/g, ' '), invoices: 0, value: 0 };
      row.invoices += 1;
      if ((d.extracted?.currency || 'AUD') === 'AUD' && Number.isFinite(d.extracted?.total)) row.value = Math.round((row.value + d.extracted.total) * 100) / 100;
      byType.set(id, row);
    }
  }
  return {
    from: from.toISOString().slice(0, 10),
    to: to.toISOString().slice(0, 10),
    month: monthOf(to),
    checked: inMonth.length,
    problems: [...byType.values()].sort((a, b) => b.invoices - a.invoices || b.value - a.value),
    problemTotal: caught,
    hoursSavedEstimate: Math.round((inMonth.length * MINUTES_SAVED_PER_INVOICE) / 6) / 10,
    minutesPerInvoice: MINUTES_SAVED_PER_INVOICE,
  };
}
