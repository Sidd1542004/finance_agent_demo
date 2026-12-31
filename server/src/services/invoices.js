// Glue between the API and the invoice agent: run the agent, apply a person's
// actions (approve, reject, link a PO, schedule and record payments, ...) and
// keep the audit trail.

import { runAgent } from '../agent/core/loop.js';
import { stamp, stampIso } from '../clock.js';
import { createInvoiceAgent } from '../agent/finance/invoiceAgent.js';
import { createExtractor, createVisionReader, extractWithRules, isEmptyReading } from '../agent/finance/extract.js';
import { createAbrLookup } from '../agent/finance/abr.js';
import { receivedOnly, normaliseAbn } from '../agent/finance/rules.js';
import { allowedActions, ActionError, AWAITING_DECISION, readerState } from '../agent/finance/lifecycle.js';
import { planReread, actGuard, nextActAt } from '../agent/finance/rereadPlan.js';
import { payablesSummary, todayIso } from '../agent/finance/due.js';
import { sampleLedger } from '../integrations/sampleLedger.js';
import { Invoice, AgentRun, Payment, PurchaseOrder, PaymentJob, SimBankTransaction, OutboxMessage } from '../models/index.js';
import { NOTICE_KINDS } from '../agent/finance/paymentEmails.js';
import { config } from '../config.js';
import { HttpError, recordAudit } from './runs.js';
import { createInvoiceActions, PAYMENT_METHODS } from './invoiceActions.js';
import { createCalendar } from '../agent/finance/businessDays.js';
import { BANK_METHODS } from '../agent/finance/beneficiary.js';
import { documentsFor } from './invoiceDocuments.js';
import { policySnapshot, maySlipRecord } from './policySettings.js';
import { paymentFor, transactionFor, noticeFor } from './bankViews.js';

// When bank payments may run: business days, bank holidays, cut-off, in TIME_ZONE.
export const paymentCalendar = createCalendar({
  timeZone: config.timeZone,
  businessDays: config.payments.businessDays,
  holidays: config.payments.holidays,
  cutoff: config.payments.cutoff,
  defaultTime: config.payments.defaultTime,
});

export const extractor = createExtractor(config);
export const visionReader = createVisionReader(config);
export const abrLookup = createAbrLookup(config);

// When the AI reader is configured but fails (unavailable, timed out, invalid
// answer), the rules reader stands in for it. The invoice then goes to Needs
// Review with approval blocked (invoiceAgent.js ai_reader_unavailable).
export function readerFallback(log = console) {
  return async (text, fb) => {
    if (fb.code === 'auth') log.error?.('The AI reader is not working: Groq rejected GROQ_API_KEY. Invoices are being read by the rules reader.');
    else log.warn?.(`AI reader unavailable (${fb.code}); invoice read by the rules reader.`);
    return extractWithRules(text, { fallback: fb });
  };
}

const agentParts = {
  ledger: sampleLedger,
  abr: abrLookup,
  policy: config.policy,
  save: (invoice) => invoice.save(),
  today: () => todayIso(),
};
const defaultAgent = createInvoiceAgent({ ...agentParts, extract: extractor.extract, fallback: extractor.mode === 'groq' ? readerFallback() : null });

/** Read invoice text with the configured reader (and its fallback): { reading, fellBack }. See invoiceAgent.js read. */
export const readInvoiceText = (text) => defaultAgent.read(text);

// The AI reader alone, with no stand-in: throws when it is still unavailable (services/reread.js).
const aiOnlyAgent = createInvoiceAgent({ ...agentParts, extract: extractor.extract, fallback: null });
export async function readWithAi(text) {
  const { reading } = await aiOnlyAgent.read(text);
  if (isEmptyReading(reading)) throw Object.assign(new Error('The AI reader returned no invoice fields.'), { code: 'bad_output' });
  return reading;
}

// What the agent does on its own after its checks and after an approval (services/automation.js
// sets these when it is loaded; it imports this file, so it is not imported here). Never throws
// into the caller: a failed automation leaves the invoice where the agent or the person put it.
// rereadQueued: services/reread.js, when an invoice starts waiting there. afterReread: services/demo.js,
// the demo month's history on an invoice that was read later.
export const automationHooks = { afterAgent: null, afterApproval: null, rereadQueued: null, afterReread: null };
export async function runHook(name, id, log = console) {
  const hook = automationHooks[name];
  if (!hook) return;
  try {
    await hook(id);
  } catch (err) {
    log.error?.(`The agent's ${name} automation failed for invoice ${id}: ${err?.message || err}`);
  }
}

const delaysMs = () => config.aiRetryDelaysSeconds.map((s) => s * 1000);
const ACT_GUARD_MS = 2 * 60 * 1000; // longer than the agent's steps on one invoice take

/**
 * The agent's own steps after its checks (afterAgent), on record while they run: if the server stops
 * half way (Vercel ends a function) or a step fails (the email could not be sent), the queue
 * (services/reread.js) finishes them, instead of a draft nobody sends. True if they wait there now.
 */
async function runAfterAgent(id, log = console) {
  const hook = automationHooks.afterAgent;
  const inv = hook && (await Invoice.findById(id).select('status reread').lean());
  if (!inv || !AWAITING_DECISION.includes(inv.status)) return false;
  const guard = actGuard({ now: Date.now(), delaysMs: delaysMs(), guardMs: ACT_GUARD_MS });
  const mine = { _id: id, 'reread.stage': 'act', 'reread.since': guard.since, 'reread.status': 'waiting' };
  await Invoice.updateOne({ _id: id }, { $set: { reread: guard } });
  try {
    await hook(id);
    await Invoice.updateOne(mine, { $set: { reread: inv.reread ?? null } });
    return false;
  } catch (err) {
    const reason = String(err?.message || err).slice(0, 300);
    log.error?.(`The agent's afterAgent automation failed for invoice ${id}; it is tried again: ${reason}`);
    await Invoice.updateOne(mine, { $set: { 'reread.nextAt': nextActAt(0, { now: Date.now(), delaysMs: delaysMs() }), 'reread.code': 'act_failed', 'reread.reason': reason } });
    return true;
  }
}

/** Queue it, drop it from the queue, or leave it, after a run (agent/finance/rereadPlan.js). True if it now waits. */
async function planRereadFor(invoice) {
  const stored = await Invoice.findById(invoice._id).select('reread').lean();
  const next = planReread(invoice, stored?.reread || null, { now: Date.now(), delaysMs: delaysMs() });
  if (next !== undefined) await Invoice.updateOne({ _id: invoice._id }, { $set: { reread: next } });
  return next?.status === 'waiting';
}

// `reading`: a scan or photo the vision reader has already read (see uploads.js), or a
// mailbox import read before its invoice was created (with `fellBack`: how it was read).
// `automate`: false to skip the agent's automations after the run (Load demo month's history).
// `queueNow`: false when the caller starts the re-read queue itself, once it is finished.
// `fromQueue`: the queue runs it (services/reread.js) and keeps its own record.
export async function processInvoice(invoice, { reading = null, fellBack = null, automate = true, queueNow = true, fromQueue = false } = {}) {
  const agent = defaultAgent;
  // The policy this run checks against, fixed for the whole run and kept on it
  // ("Checked at 99% match threshold (policy v3)"). A later save does not change it.
  const snapshot = policySnapshot();
  const policy = Object.freeze({ ...config.policy });
  const run = await AgentRun.create({ agent: agent.name, invoiceId: invoice._id, status: 'running', steps: [], policy: snapshot });

  const result = await runAgent(
    agent,
    { invoice, reading, fellBack, policy },
    {
      onStep: async (_step, steps) => {
        run.steps = [...steps];
        await run.save();
      },
    },
  );

  // If even the escalate stage failed, make sure the invoice is not left looking fine.
  if (!result.outcome) {
    const reason = `The agent could not finish: ${result.error?.message || 'unknown error'}`;
    await Invoice.updateOne({ _id: invoice._id }, { $set: { status: 'failed', decision: { outcome: 'failed', reasons: [reason] } } });
    await recordAudit({ subjectKind: 'invoice', subjectId: invoice._id, actor: 'Agent', action: 'failed', from: invoice.status, to: 'failed', reason });
  }

  run.status = result.outcome || 'failed';
  run.finishedAt = stamp();
  await run.save();
  // Read by the rules reader because the AI was busy: it waits to be read again by the AI (services/reread.js).
  let queued = extractor.mode === 'groq' && result.outcome && !fromQueue ? await planRereadFor(invoice) : false;
  // Waiting for the AI: only an identical document is acted on now, and the queue does the rest.
  if (automate && result.outcome) {
    if (queued) await runHook('afterAgent', invoice._id);
    else queued = await runAfterAgent(invoice._id);
  }
  if (queued && queueNow) await runHook('rereadQueued', invoice._id);
  return result;
}

const actions = createInvoiceActions({
  store: sampleLedger,
  policy: config.policy,
  // EFT, BPAY and Card go through the simulated bank (AUD only). Cheque and Other are recorded by hand.
  bank: { calendar: paymentCalendar, methods: BANK_METHODS, currencies: ['AUD'] },
  rerun: async (id) => {
    const doc = await Invoice.findById(id);
    if (doc) await processInvoice(doc);
  },
});

export async function getInvoiceDetail(id, actor = null) {
  const invoice = await Invoice.findById(id).lean();
  if (!invoice) throw new HttpError(404, 'That invoice no longer exists.');
  const [run, payment, po, documents] = await Promise.all([
    AgentRun.findOne({ invoiceId: id }).sort({ createdAt: -1 }).lean(),
    Payment.findOne({ invoiceId: id }).lean(),
    invoice.matchedPo ? sampleLedger.findPurchaseOrder(invoice.matchedPo) : null,
    documentsFor(invoice), // the invoice's original, its purchase order and delivery slip
  ]);
  const partial = AWAITING_DECISION.includes(invoice.status) ? receivedOnly(invoice, config.policy.gstRatePct) : null;
  const ctx = { payment: payment ? { ...payment, id: String(payment._id) } : null, receivedOnly: partial, policy: config.policy, actor, ...readerState(invoice, run) };

  // POs a reviewer can link: the supplier's when it is known, otherwise all.
  let linkablePos = [];
  if (AWAITING_DECISION.includes(invoice.status)) {
    const filter = invoice.supplier?.abn ? { vendorAbn: normaliseAbn(invoice.supplier.abn) } : {};
    linkablePos = (await PurchaseOrder.find(filter).select('poNumber vendorName raisedOn').sort({ poNumber: 1 }).lean()).map((p) => ({
      poNumber: p.poNumber,
      vendorName: p.vendorName,
      raisedOn: p.raisedOn,
    }));
  }
  // The bank side of the payment: its jobs, the simulated bank's transaction, and notices to the supplier.
  const ref = payment?.confirmation?.txnRef || payment?.submission?.txnRef || null;
  const [jobs, bankTransaction, notices] = payment
    ? await Promise.all([
        PaymentJob.find({ paymentId: payment._id }).select('-history').sort({ createdAt: 1 }).lean(),
        ref ? SimBankTransaction.findOne({ ref }).select('-requestHash -idempotencyKey').lean() : null,
        OutboxMessage.find({ invoiceId: invoice._id, kind: { $in: NOTICE_KINDS } })
          .sort({ createdAt: -1 })
          .lean(),
      ])
    : [[], null, []];
  const calendar = { timeZone: paymentCalendar.timeZone, cutoff: paymentCalendar.cutoff, defaultTime: paymentCalendar.defaultTime, nextSlot: paymentCalendar.nextSlot(new Date()) };
  // Stored bank details as this person may see them (masked, or hidden from reviewers).
  return {
    invoice,
    run,
    payment: paymentFor(payment, actor),
    po,
    receivedOnly: partial,
    actions: allowedActions(invoice, ctx),
    linkablePos,
    paymentMethods: PAYMENT_METHODS,
    bankMethods: BANK_METHODS,
    paymentCalendar: calendar,
    jobs,
    bankTransaction: transactionFor(bankTransaction, actor),
    notices: notices.map((n) => noticeFor(n, actor)),
    documents,
    // Whether this person may record a delivery slip in the app (Settings: slipRecorderRoles).
    mayRecordSlip: maySlipRecord(actor),
  };
}

async function addHumanStep(id, summary) {
  const run = await AgentRun.findOne({ invoiceId: id }).sort({ createdAt: -1 });
  if (!run) return;
  run.steps = [...run.steps, { stage: 'human', status: 'done', summary, detail: null, ms: 0, at: stampIso() }];
  await run.save();
}

/** One action, without the invoice detail: the agent's automations use it. Throws ActionError. */
export async function runAction(id, action, input, actor) {
  const { summary } = await actions.perform(id, action, input || {}, actor);
  // Actions that re-run the agent start a new run; the person's step goes on the latest one.
  await addHumanStep(id, summary);
  return summary;
}

// `actor`: the signed-in user { id, name, roles }. Every API call passes one.
// `automate`: false to skip the agent's automations after it (Load demo month's history).
export async function performInvoiceAction(id, action, input, actor = null, { automate = true } = {}) {
  try {
    await runAction(id, action, input, actor);
  } catch (err) {
    if (err instanceof ActionError) throw new HttpError(err.status, err.message, err.extra);
    throw err;
  }
  // After a person's approval, the agent may schedule the payment (autoSchedulePayments).
  if (automate && ['approve', 'approve_received'].includes(action)) await runHook('afterApproval', id);
  return getInvoiceDetail(id, actor);
}

// The earlier API: approve | approve_received | reject.
export function applyHumanDecision(id, { decision, decidedBy, note }, actor = null) {
  if (!['approve', 'approve_received', 'reject'].includes(decision)) throw new HttpError(400, 'Choose approve, approve the received quantity only, or reject.');
  return performInvoiceAction(id, decision, { decidedBy, note }, actor);
}

/** For /api/health: invoices read by the rules reader because the AI reader failed, still waiting for a person. */
export async function readerFallbackStatus() {
  const filter = { aiFallback: { $ne: null }, status: { $in: [...AWAITING_DECISION, 'failed'] } };
  const [count, latest] = await Promise.all([
    Invoice.countDocuments(filter),
    Invoice.findOne({ aiFallback: { $ne: null } })
      .sort({ 'aiFallback.at': -1 })
      .select('aiFallback.at aiFallback.code')
      .lean(),
  ]);
  return { invoicesWaiting: count, lastAt: latest?.aiFallback?.at || null, lastCode: latest?.aiFallback?.code || null };
}

// Overdue and due-soon invoices and the cash needed.
export async function getPayables() {
  const docs = await Invoice.find({ status: { $in: ['under_review', 'needs_review', 'on_hold', 'approved', 'payment_pending', 'payment_processing', 'payment_failed'] } })
    .select('status extracted.invoiceNumber extracted.vendorName extracted.total extracted.currency extracted.dueDate extracted.invoiceDate extracted.paymentTerms approval')
    .lean();
  const payments = await Payment.find({ invoiceId: { $in: docs.map((d) => d._id) } }).lean();
  return payablesSummary(
    docs.map((d) => ({ ...d, id: String(d._id), payment: payments.find((p) => String(p.invoiceId) === String(d._id)) || null })),
    todayIso(),
  );
}
