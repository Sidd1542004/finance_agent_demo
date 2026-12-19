// What a person can do to an invoice after the agent has prepared it:
// approve, reject, hold, link a PO, clear a duplicate, schedule and record a
// (simulated) payment, reverse an approval, open a recovery.
//
// Written against a small store interface (getInvoice, claimInvoice, ...) so
// the same rules run on MongoDB (integrations/sampleLedger.js) and in memory
// in the tests (integrations/memoryLedger.js). Every status change goes
// through claimInvoice, which only succeeds if the invoice is still in the
// status the decision was made from: two clicks cannot both succeed.

import { assertAction, ActionError, failedChecks, STATUS_LABEL, PROCESSING, readerState } from '../agent/finance/lifecycle.js';
import { receivedOnly, cents, isNum } from '../agent/finance/rules.js';
import { fmtMoney } from '../agent/finance/validation.js';
import { todayIso } from '../agent/finance/due.js';
import { stamp } from '../clock.js';
import { correctionChanges, describeChange } from '../agent/finance/corrections.js';
import { buildHints } from '../agent/finance/supplierHints.js';
import { beneficiaryBlock, beneficiarySnapshot } from '../agent/finance/beneficiary.js';
import { remainingToPay, bankAmountProblem } from '../agent/finance/paymentRules.js';

export const PAYMENT_METHODS = ['EFT', 'BPAY', 'Card', 'Cheque', 'Other'];
const ISO = /^\d{4}-\d{2}-\d{2}$/;
export const CHANGED = 'This invoice changed while you were deciding. Reload it and try again.';

/**
 * `bank` (optional): { calendar, methods, currencies }. When given, payments by
 * those methods (EFT, BPAY, Card) are executed through the (simulated) bank:
 * they need verified supplier bank details, a business day before the
 * cut-off, the full remaining amount, and get an execution job; only the bank
 * confirms them. Without it (the earlier behaviour, and Cheque/Other always),
 * a payment is a record that a person completes with Record payment.
 */
// The agent run that proposed an action (orchestrator/runs.js). A symbol: no request body can carry one.
export const PROPOSED_BY = Symbol('proposed by orchestrator run');

export function createInvoiceActions({ store, policy, rerun, now = () => new Date(), bank = null }) {
  const bankRouted = (method) => Boolean(bank) && bank.methods.includes(method);

  // Check a bank payment before anything changes. Returns what to store.
  async function planBankPayment({ invoice, payment, method, input, m }) {
    const currency = invoice.extracted?.currency || 'AUD';
    if (!bank.currencies.includes(currency)) {
      throw new ActionError(400, `The simulated bank pays ${bank.currencies.join(', ')} only. Pay this ${currency} invoice by Cheque or Other.`);
    }
    const remaining = remainingToPay(invoice, payment);
    const requested = input.amount === undefined || input.amount === null || input.amount === '' ? remaining : Number(input.amount);
    const problem = bankAmountProblem(requested, remaining, m);
    if (problem) throw new ActionError(400, problem);

    let slot;
    if (ISO.test(input.scheduledFor || '')) {
      slot = bank.calendar.validateSlot({ date: input.scheduledFor, time: input.scheduledTime || undefined, now: now() });
    } else {
      // No date chosen: the due date if it is still ahead and a business day, otherwise the next possible slot.
      const next = bank.calendar.nextSlot(now());
      const due = invoice.due?.date;
      const date = due && due > next.date && bank.calendar.isBusinessDay(due) ? due : next.date;
      slot = bank.calendar.validateSlot({ date, time: date === next.date ? next.time : bank.calendar.defaultTime, now: now() });
    }
    if (!slot.ok) {
      throw new ActionError(400, `${slot.problem} The next possible time is ${slot.suggestion.date} at ${slot.suggestion.time} (${bank.calendar.timeZone}).`, {
        suggestion: slot.suggestion,
      });
    }

    const { vendor, pending } = await store.beneficiaryFor(invoice.supplier?.abn || invoice.extracted?.abn);
    const block = beneficiaryBlock(vendor, pending, method);
    if (block) throw new ActionError(409, block);
    return {
      amount: requested,
      currency,
      scheduledFor: slot.date,
      scheduledTime: slot.time,
      scheduledAt: slot.runAt,
      timeZone: bank.calendar.timeZone,
      beneficiary: beneficiarySnapshot(vendor, method),
    };
  }

  // `actor`: an authenticated actor (auth/roles.js). Without one, nothing is done (401).
  async function perform(id, actionId, input = {}, actor = null) {
    const invoice = await store.getInvoice(id);
    if (!invoice) throw new ActionError(404, 'That invoice no longer exists.');
    const payment = await store.getPayment(invoice.id);
    const partial = receivedOnly(invoice, policy.gstRatePct);
    // A Received invoice may be processed again only if the agent never started on it.
    const hasRun = invoice.status === 'received' && store.hasAgentRun ? await store.hasAgentRun(invoice.id) : true;
    const { who, actorId, note } = assertAction(invoice, actionId, input, {
      payment,
      receivedOnly: partial,
      policy,
      actor,
      ...readerState(invoice, hasRun, now().getTime()),
    });
    // Who decided, on every decision record: the name, and the account when signed in.
    const by = { decidedBy: who, ...(actorId ? { decidedById: actorId } : {}) };
    const idOf = actorId ? { actorId } : {};
    const byId = actorId ? { byId: actorId } : {};

    const at = stamp(now()).toISOString();
    const from = invoice.status;
    const cur = invoice.extracted?.currency || 'AUD';
    const m = (n) => fmtMoney(n, cur);
    // An action a person approved from an agent run's proposal says so (orchestrator/runs.js sets it; a request body cannot).
    const run = typeof input[PROPOSED_BY] === 'string' && /^run_[A-Za-z0-9_-]{8,40}$/.test(input[PROPOSED_BY]) ? input[PROPOSED_BY] : null;
    const ev = (to, extra = {}) => {
      const e = { actor: who, ...idOf, action: actionId, from, to: to ?? from, reason: note || null, ...extra };
      if (run) e.detail = [e.detail, `Proposed by orchestrator run ${run}.`].filter(Boolean).join(' ');
      return e;
    };
    const claim = async (to, set = {}, extra = {}) => {
      const updated = await store.claimInvoice(invoice.id, from, { status: to, ...set }, ev(to, extra));
      if (!updated) throw new ActionError(409, CHANGED);
      return updated;
    };
    const exceptions = failedChecks(invoice).map((c) => c.id);

    switch (actionId) {
      case 'approve':
      case 'approve_received': {
        const amount = actionId === 'approve_received' ? partial.total : invoice.extracted.total;
        const approval = {
          decision: actionId,
          ...by,
          note,
          decidedAt: at,
          amount,
          invoiceTotal: invoice.extracted.total,
          exceptions,
          score: invoice.match?.score?.total ?? null,
        };
        await claim(
          'approved',
          { approval },
          {
            detail: `Approved ${m(amount)}${actionId === 'approve_received' ? ` of ${m(invoice.extracted.total)} (received quantity only)` : ''}${exceptions.length ? ` with ${exceptions.length} exception(s)` : ''}. No payment yet.`,
          },
        );
        return {
          summary: `${actionId === 'approve_received' ? 'Approved for the received quantity only' : 'Approved'} by ${who}: ${m(amount)}.${note ? ` Note: ${note}` : ''} Payment not scheduled yet.`,
        };
      }

      case 'reject':
        await claim('rejected', { rejection: { ...by, note, decidedAt: at } });
        return { summary: `Rejected by ${who}. Note: ${note}` };

      case 'hold':
        await claim('on_hold', { hold: { ...by, note, decidedAt: at } });
        return { summary: `Placed on hold by ${who}. Note: ${note}` };

      case 'request_correction':
        await claim('on_hold', { correction: { decidedBy: who, note, requestedAt: at } }, { detail: 'Corrected invoice requested from the supplier.' });
        return { summary: `Corrected invoice requested by ${who}: ${note}` };

      case 'link_po': {
        const poNumber = String(input.poNumber || '')
          .trim()
          .toUpperCase();
        if (!poNumber) throw new ActionError(400, 'Choose the purchase order to link.');
        const po = await store.findPurchaseOrder(poNumber);
        if (!po) throw new ActionError(400, `Purchase order ${poNumber} does not exist.`);
        await claim('processing', { poOverride: { poNumber, decidedBy: who, note, at } }, { detail: `Linked ${poNumber}. Re-checked by the agent.` });
        await rerun(invoice.id);
        return { summary: `Purchase order ${poNumber} linked by ${who}${note ? `: ${note}` : ''}. The agent re-checked the invoice.` };
      }

      case 'clear_duplicate':
        await claim('processing', { duplicateCleared: { decidedBy: who, note, at } }, { detail: 'Marked as not a duplicate. Re-checked by the agent.' });
        await rerun(invoice.id);
        return { summary: `Marked as not a duplicate by ${who}: ${note}. The agent re-checked the invoice.` };

      case 'rerun':
        await claim('processing', {}, { detail: 'Sent back to the agent.' });
        await rerun(invoice.id);
        return { summary: `Processed again at ${who}'s request.` };

      case 'edit_fields': {
        // Checked before anything changes: types, formats, and that something actually changes.
        const changes = correctionChanges(invoice.extracted, input.fields);
        const made = changes.map((c) => ({ ...c, by: who, note, at }));
        const described = changes.map(describeChange).join('; ');
        await claim('processing', { corrections: [...(invoice.corrections || []), ...made] }, { detail: `Corrected ${described}. Re-checked by the agent.`, changes });
        await rerun(invoice.id);
        // What the agent learns: where this supplier prints these fields, for its later invoices.
        const after = await store.getInvoice(invoice.id);
        if (store.saveSupplierHints && after?.supplier?.abn) {
          const hints = buildHints({ supplier: after.supplier, corrections: made, text: invoice.rawText, by: who, at });
          if (hints.length) await store.saveSupplierHints(hints);
        }
        return { summary: `Fields corrected by ${who}: ${described}. Note: ${note}. The agent re-checked the invoice on the corrected values.` };
      }

      case 'schedule_payment': {
        const method = PAYMENT_METHODS.includes(input.method) ? input.method : 'EFT';
        const viaBank = bankRouted(method);
        const dupes = await store.duplicatePayments(invoice);
        if (dupes.length)
          throw new ActionError(
            409,
            `A payment already exists for what looks like the same invoice (${dupes[0].invoiceNumber || 'no number'}, ${m(dupes[0].amount)}). It will not be paid twice.`,
          );
        const amount = isNum(invoice.approval?.amount) ? invoice.approval.amount : invoice.extracted.total;
        // Bank payments are checked in full (amount, calendar, verified bank details) before anything changes.
        const plan = viaBank ? await planBankPayment({ invoice, payment, method, input, m }) : null;
        const scheduledFor = plan ? plan.scheduledFor : ISO.test(input.scheduledFor || '') ? input.scheduledFor : invoice.due?.date || todayIso(now());
        const when = plan ? `${scheduledFor} at ${plan.scheduledTime} (${plan.timeZone})` : scheduledFor;
        const version = payment ? (payment.scheduleVersion || 1) + 1 : 1;
        // Fields that describe this schedule. route 'bank': executed and confirmed by the simulated bank.
        const scheduleFields = {
          method,
          scheduledFor,
          scheduledBy: who,
          ...(actorId ? { scheduledById: actorId } : {}),
          route: viaBank ? 'bank' : 'manual',
          scheduleVersion: version,
          scheduledAt: plan?.scheduledAt ?? null,
          timeZone: plan?.timeZone ?? null,
          beneficiary: plan?.beneficiary ?? null,
          currency: cur,
          approvalSnapshot: invoice.approval
            ? { decidedBy: invoice.approval.decidedBy, decidedById: invoice.approval.decidedById || null, decidedAt: invoice.approval.decidedAt, amount }
            : null,
        };
        await claim(
          'payment_pending',
          {},
          {
            detail: `${m(amount)} by ${method}, scheduled for ${when}.${viaBank ? ' Through the simulated bank: not paid until the bank confirms it.' : ''} Simulated: no money moves.`,
          },
        );
        let saved = null;
        try {
          // A payment record for this invoice already exists (a failed attempt,
          // or one cancelled when the invoice was reopened for review): reactivate
          // it rather than creating a second one, which the unique index on
          // invoiceId would refuse anyway.
          if (payment && ['failed', 'cancelled', 'on_hold'].includes(payment.status)) {
            saved = await store.updatePayment(
              payment.id,
              [payment.status],
              {
                status: 'queued',
                ...scheduleFields,
                attempts: (payment.attempts || 1) + 1,
                failure: null,
                // The earlier bank instruction is kept in the history; the retry gets a new one (and a new idempotency key).
                submission: null,
                submissions: payment.submission ? [...(payment.submissions || []), payment.submission] : payment.submissions || [],
              },
              {
                event: 'rescheduled',
                by: who,
                ...byId,
                detail: payment.status === 'failed' ? 'Retried after a failed payment.' : 'Rescheduled after the invoice was reopened and decided again.',
              },
            );
            if (!saved) throw Object.assign(new Error('changed'), { code: 'CHANGED' });
          } else if (!payment) {
            saved = await store.createPayment({
              invoiceId: invoice.id,
              vendorName: invoice.supplier?.name || invoice.extracted.vendorName,
              vendorAbn: invoice.supplier?.abn || invoice.extracted.abn,
              invoiceNumber: invoice.extracted.invoiceNumber,
              amount,
              invoiceTotal: invoice.extracted.total,
              dueDate: invoice.due?.date || invoice.extracted.dueDate || null,
              approvedBy: invoice.approval?.decidedBy || null,
              reference:
                String(input.reference || '')
                  .trim()
                  .slice(0, 80) || null,
              simulated: true,
              ...scheduleFields,
            });
          } else {
            // payment.status is 'queued', 'processing' or 'paid': something else
            // scheduled or paid it at the same moment. Never a second payment for one invoice.
            throw Object.assign(new Error('duplicate key'), { code: 11000 });
          }
          if (viaBank) {
            await store.cancelPaymentJobs(saved.id, { status: 'superseded', by: who, reason: 'Scheduled again.' });
            await store.createPaymentJob({ paymentId: saved.id, invoiceId: invoice.id, runAt: plan.scheduledAt, scheduleVersion: version, by: who });
          }
        } catch (err) {
          // Undo: no payment may be left queued without its job, and the invoice goes back.
          if (saved)
            await store.updatePayment(
              saved.id,
              ['queued'],
              { status: 'cancelled' },
              { event: 'cancelled', by: 'System', detail: 'Scheduling could not finish, so it was undone.' },
            );
          await store.claimInvoice(
            invoice.id,
            'payment_pending',
            { status: from },
            { actor: 'System', action: 'undo', from: 'payment_pending', to: from, reason: 'The payment could not be created, so scheduling was undone.' },
          );
          if (err?.code === 11000 || err?.code === 'CHANGED') throw new ActionError(409, 'A payment for this invoice already exists. It will not be created twice.');
          throw err;
        }
        return {
          summary: `Payment of ${m(amount)} scheduled by ${who} for ${when} (${method}).${viaBank ? ' It runs through the simulated bank and counts as paid only when the bank confirms it.' : ''} Simulated: no money moves.`,
        };
      }

      case 'reschedule_payment': {
        const method = PAYMENT_METHODS.includes(input.method) ? input.method : payment.method || 'EFT';
        const viaBank = bankRouted(method);
        const plan = viaBank ? await planBankPayment({ invoice, payment, method, input, m }) : null;
        const scheduledFor = plan ? plan.scheduledFor : ISO.test(input.scheduledFor || '') ? input.scheduledFor : payment.scheduledFor;
        const when = plan ? `${scheduledFor} at ${plan.scheduledTime} (${plan.timeZone})` : scheduledFor;
        const version = (payment.scheduleVersion || 1) + 1;
        // Only if it is still the schedule the person looked at: not submitted, not rescheduled meanwhile.
        const updated = await store.updatePayment(
          payment.id,
          { status: [payment.status], scheduleVersion: payment.scheduleVersion || 1 },
          {
            method,
            scheduledFor,
            scheduledBy: who,
            ...(actorId ? { scheduledById: actorId } : {}),
            route: viaBank ? 'bank' : 'manual',
            scheduleVersion: version,
            scheduledAt: plan?.scheduledAt ?? null,
            timeZone: plan?.timeZone ?? null,
            beneficiary: plan?.beneficiary ?? null,
          },
          { event: 'rescheduled', by: who, ...byId, detail: `${method}, ${when}.${note ? ` ${note}` : ''}` },
        );
        if (!updated) throw new ActionError(409, 'The payment changed meanwhile (it may have been submitted to the bank). Reload the invoice.');
        // The old job can never run: it is superseded here, and a job only runs for the current version anyway.
        await store.cancelPaymentJobs(payment.id, { status: 'superseded', by: who, reason: 'Rescheduled.' });
        if (viaBank) await store.createPaymentJob({ paymentId: payment.id, invoiceId: invoice.id, runAt: plan.scheduledAt, scheduleVersion: version, by: who });
        await store.updateInvoice(invoice.id, {}, ev(from, { detail: `Payment rescheduled to ${when} by ${method}.` }));
        return { summary: `Payment rescheduled by ${who} to ${when} (${method}).` };
      }

      case 'cancel_payment': {
        const stopped = await store.updatePayment(payment.id, ['queued', 'on_hold'], { status: 'cancelled' }, { event: 'cancelled', by: who, ...byId, detail: note });
        if (!stopped) throw new ActionError(409, 'The payment changed meanwhile (it may have been submitted to the bank). Reload the invoice.');
        await store.cancelPaymentJobs(payment.id, { by: who, reason: note });
        try {
          await claim('approved', {}, { detail: 'The scheduled payment was cancelled before it was submitted. The invoice is still approved.' });
        } catch (err) {
          const restored = await store.updatePayment(
            payment.id,
            ['cancelled'],
            { status: payment.status },
            { event: 'restored', by: 'System', detail: 'The invoice changed at the same time.' },
          );
          if (restored) await store.ensurePaymentJob(restored);
          throw err;
        }
        return { summary: `Scheduled payment cancelled by ${who}: ${note}. The invoice is still approved and can be scheduled again.` };
      }

      case 'record_payment': {
        const reference = String(input.reference || '')
          .trim()
          .slice(0, 80);
        if (!reference) throw new ActionError(400, 'Enter the payment reference as evidence of the payment.');
        const paidOn = ISO.test(input.paidOn || '') ? input.paidOn : todayIso(now());
        const method = PAYMENT_METHODS.includes(input.method) ? input.method : payment.method || 'EFT';
        const already = payment.paidAmount || 0;
        const amount = input.amount === undefined || input.amount === '' ? payment.amount - already : Number(input.amount);
        if (!isNum(amount) || amount <= 0) throw new ActionError(400, 'Enter the amount paid.');
        const total = Math.round((already + amount) * 100) / 100;
        if (cents(total) > cents(payment.amount)) throw new ActionError(400, `That is more than the ${m(payment.amount)} payment.`);
        if (cents(total) < cents(payment.amount)) {
          // A part payment is recorded, but the invoice stays Payment Pending.
          const p = await store.updatePayment(
            payment.id,
            ['queued'],
            { paidAmount: total, reference, method },
            { event: 'part_payment', by: who, detail: `${m(amount)} on ${paidOn}, reference ${reference}` },
          );
          if (!p) throw new ActionError(409, CHANGED);
          await store.updateInvoice(invoice.id, {}, ev(from, { action: 'part_payment', detail: `Part payment of ${m(amount)} recorded (${m(total)} of ${m(payment.amount)}).` }));
          return { summary: `Part payment of ${m(amount)} recorded by ${who} (reference ${reference}). ${m(payment.amount - total)} is still to pay.` };
        }
        await claim('payment_completed', {}, { detail: `${m(amount)} paid on ${paidOn} by ${method}, reference ${reference}. Simulated.` });
        const p = await store.updatePayment(
          payment.id,
          ['queued'],
          { status: 'paid', paidOn, paidAmount: total, reference, method, recordedBy: who },
          { event: 'paid', by: who, detail: `reference ${reference}` },
        );
        if (!p) {
          await store.claimInvoice(
            invoice.id,
            'payment_completed',
            { status: from },
            { actor: 'System', action: 'undo', from: 'payment_completed', to: from, reason: 'The payment changed at the same time, so recording was undone.' },
          );
          throw new ActionError(409, 'The payment changed at the same time (for example a bank match). Reload and check before recording it.');
        }
        return { summary: `Payment recorded by ${who}: ${m(amount)} on ${paidOn} (${method}, reference ${reference}).` };
      }

      case 'payment_failed': {
        await claim('payment_failed', {}, { detail: 'The payment did not go through.' });
        const p = await store.updatePayment(payment.id, ['queued'], { status: 'failed', failure: { reason: note, by: who, at } }, { event: 'failed', by: who, detail: note });
        if (!p) {
          await store.claimInvoice(
            invoice.id,
            'payment_failed',
            { status: from },
            { actor: 'System', action: 'undo', from: 'payment_failed', to: from, reason: 'The payment changed at the same time.' },
          );
          throw new ActionError(409, CHANGED);
        }
        return { summary: `Payment marked as failed by ${who}: ${note}` };
      }

      case 'reverse_approval':
      case 'cancel': {
        const to = actionId === 'reverse_approval' ? 'rejected' : 'cancelled';
        let stopped = null;
        if (payment?.status === 'processing') throw new ActionError(409, PROCESSING);
        if (payment && ['queued', 'failed', 'on_hold'].includes(payment.status)) {
          stopped = await store.updatePayment(payment.id, ['queued', 'failed', 'on_hold'], { status: 'cancelled' }, { event: 'cancelled', by: who, ...byId, detail: note });
          if (!stopped) throw new ActionError(409, 'The payment went out at the same time. Reload the invoice; if it was paid, start a recovery instead.');
        } else if (payment?.status === 'paid') {
          throw new ActionError(409, 'This payment has already been made. Start a recovery instead.');
        }
        try {
          await claim(
            to,
            actionId === 'reverse_approval' ? { reversal: { ...by, note, at, from, approval: invoice.approval || null } } : { cancellation: { ...by, note, at, from } },
            {
              detail: stopped ? 'The scheduled payment was cancelled before it was made.' : invoice.approval ? 'No payment had been scheduled.' : null,
            },
          );
        } catch (err) {
          if (stopped) {
            const restored = await store.updatePayment(
              payment.id,
              ['cancelled'],
              { status: payment.status },
              { event: 'restored', by: 'System', detail: 'The invoice changed at the same time.' },
            );
            if (restored) await store.ensurePaymentJob?.(restored);
          }
          throw err;
        }
        // Any pending execution job goes with the payment.
        if (stopped) await store.cancelPaymentJobs?.(payment.id, { by: who, reason: note });
        return {
          summary: `${actionId === 'reverse_approval' ? 'Approval reversed' : 'Invoice cancelled'} by ${who}: ${note}.${stopped ? ' The scheduled payment was cancelled.' : ''} The original approval is kept in the history.`,
        };
      }

      case 'reopen': {
        let stopped = null;
        if (payment?.status === 'processing') throw new ActionError(409, PROCESSING);
        if (payment && ['queued', 'failed', 'on_hold'].includes(payment.status)) {
          stopped = await store.updatePayment(
            payment.id,
            ['queued', 'failed', 'on_hold'],
            { status: 'cancelled' },
            { event: 'cancelled', by: who, ...byId, detail: `Payment cancelled: the invoice was reopened for review. ${note}` },
          );
          if (!stopped) throw new ActionError(409, 'The payment went out at the same time. Reload the invoice; if it was paid, start a recovery instead.');
        } else if (payment?.status === 'paid') {
          throw new ActionError(409, 'This payment has already been made. Start a recovery instead; reopening never claims a payment was reversed.');
        }
        // Whatever decision is being undone (approval, rejection or cancellation)
        // is kept here, not overwritten: the invoice's own approval/rejection/
        // cancellation field is only replaced if a person makes a fresh decision.
        const priorDecision = invoice.approval
          ? { type: 'approval', ...invoice.approval }
          : invoice.rejection
            ? { type: 'rejection', ...invoice.rejection }
            : invoice.cancellation
              ? { type: 'cancellation', ...invoice.cancellation }
              : null;
        try {
          await claim(
            'needs_review',
            { reopened: { ...by, note, at, from, priorDecision } },
            {
              detail: `Reopened for review${stopped ? '; the scheduled payment was cancelled first' : ''}. The earlier decision is kept in the history, not deleted.`,
            },
          );
        } catch (err) {
          if (stopped) {
            const restored = await store.updatePayment(
              payment.id,
              ['cancelled'],
              { status: payment.status },
              { event: 'restored', by: 'System', detail: 'The invoice changed at the same time.' },
            );
            if (restored) await store.ensurePaymentJob?.(restored);
          }
          throw err;
        }
        if (stopped) await store.cancelPaymentJobs?.(payment.id, { by: who, reason: note });
        return {
          summary: `Reopened for review by ${who}: ${note}.${stopped ? ' The scheduled payment was cancelled.' : ''} The earlier decision is kept in the history, not deleted.`,
        };
      }

      case 'start_recovery': {
        const amount = payment?.paidAmount ?? payment?.amount ?? invoice.extracted?.total;
        const recovery = { status: 'open', openedBy: who, note, openedAt: at, amount };
        await store.updateInvoice(invoice.id, { recovery }, ev(from, { detail: `Recovery of ${m(amount)} opened. The payment record is kept.` }));
        if (payment) await store.updatePayment(payment.id, ['paid'], { recovery }, { event: 'recovery_opened', by: who, detail: note });
        return { summary: `Recovery of ${m(amount)} opened by ${who}: ${note}. The payment record is kept.` };
      }

      case 'close_recovery': {
        const recovery = { ...invoice.recovery, status: 'closed', closedBy: who, closeNote: note, closedAt: at };
        await store.updateInvoice(invoice.id, { recovery }, ev(from, { detail: 'Recovery closed.' }));
        if (payment) await store.updatePayment(payment.id, ['paid'], { recovery }, { event: 'recovery_closed', by: who, detail: note });
        return { summary: `Recovery closed by ${who}: ${note}` };
      }

      default:
        throw new ActionError(400, `Unknown action. Current status: ${STATUS_LABEL[from]}.`);
    }
  }

  return { perform };
}
