// "Load demo month": wipes everything, runs the seven sample invoices through
// the agent (plus one sent twice), and records what people did next: two
// approvals (one for the received quantity only) with their payments scheduled
// (simulated), and one rejection. That gives
// the supplier emails, the bank statement and the month-end report something
// realistic to work on.

import { Invoice } from '../models/index.js';
import { sampleInvoices, renderInvoiceText } from '../seed/data.js';
import { resetEverything } from '../seed/seed.js';
import { processInvoice, performInvoiceAction, readInvoiceText, automationHooks } from './invoices.js';
import { recordAudit } from './runs.js';
import { systemActor } from '../auth/roles.js';
import { createTimeline, withTimeline } from '../clock.js';
import { withDeadline } from '../llm/deadline.js';
import { kickRereads } from './reread.js';

// ---------- the AI reader in the load ----------
//
// The load answers within seconds, whatever Groq's limits: every sample is read at once, with one
// short time limit, and nothing waits for a per-minute limit. A sample Groq refuses is read by the
// rules reader and waits in the queue like any invoice (services/reread.js); once the AI has read it,
// the checks, the agent's own steps and that sample's history below follow (afterReread).

export const LOAD = { readMs: 10000, totalMs: 20000 }; // for the readings; for every Groq call in the load

/** Every sample's reading, by sample id: { reading, fellBack }. The same document is read once. */
const readSamples = async (read) =>
  Object.fromEntries(await Promise.all(sampleInvoices.map(async (sample) => [sample.id, await withDeadline(Date.now() + LOAD.readMs, () => read(renderInvoiceText(sample)))])));

// Internal demo actors, used only by this loader (they are not accounts and
// cannot sign in). Two people, so approving and paying stay separate.
const DEMO_APPROVER = systemActor({ id: 'demo:priya', name: 'Priya N (demo)', roles: ['approver'] });
const DEMO_PAYER = systemActor({ id: 'demo:sam', name: 'Sam K (demo)', roles: ['payer'] });

// When each step happens in the demo month (UTC, about 10:30 in Sydney), so every
// invoice's history reads in order: received the day after it was issued,
// approved and scheduled before its cheque date, rejected after it arrived.
// Only the stamps on history move (clock.js): business rules still use the real
// date, so statuses and amounts are the same as without the timeline.
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
/** "14 Sep 2026" -> the next day at 00:30 UTC. */
export function receivedAfter(invoiceDate) {
  const [d, mon, y] = String(invoiceDate).split(' ');
  return new Date(Date.UTC(Number(y), MONTHS[mon], Number(d) + 1, 0, 30)).toISOString();
}
export const DEMO_TIMELINE = Object.freeze({
  duplicateReceived: '2026-10-07T00:30:00.000Z', // HOS-10482 sent again, after every sample
  approveClean: '2026-09-29T01:00:00.000Z', // HOS-10482, cheque dated 2026-10-02
  scheduleClean: '2026-09-29T03:00:00.000Z',
  approveQuantity: '2026-09-30T01:00:00.000Z', // SCP-7731, cheque dated 2026-10-03
  scheduleQuantity: '2026-09-30T03:00:00.000Z',
  rejectGst: '2026-10-05T01:00:00.000Z', // SCP-7790, received 2026-10-02
});

const HISTORY = {
  clean: [
    [DEMO_TIMELINE.approveClean, 'approve', { note: 'Matches PO-2041 and the delivery in full.' }, DEMO_APPROVER],
    [DEMO_TIMELINE.scheduleClean, 'schedule_payment', { method: 'Cheque', scheduledFor: '2026-10-02' }, DEMO_PAYER],
  ],
  'quantity-variance': [
    [DEMO_TIMELINE.approveQuantity, 'approve_received', { note: 'Paying for the 10 pallets received. The other 2 will be paid once they arrive.' }, DEMO_APPROVER],
    [DEMO_TIMELINE.scheduleQuantity, 'schedule_payment', { method: 'Cheque', scheduledFor: '2026-10-03' }, DEMO_PAYER],
  ],
  'gst-error': [[DEMO_TIMELINE.rejectGst, 'reject', { note: 'GST is wrong. Asked the supplier to reissue.' }, DEMO_APPROVER]],
};

/** What people did next with a sample, at its time in the demo month. */
async function playHistory(id, sampleId, timeline) {
  for (const [when, action, input, actor] of HISTORY[sampleId] || []) {
    timeline.at(when);
    try {
      // People's steps last month: the agent's automations do not follow them (the payments
      // stay the Cheques the bank statement matches). Its own checks above did run them.
      await performInvoiceAction(id, action, input, actor, { automate: false });
    } catch {
      /* not in a state that allows this action */
    }
  }
}

// A sample the AI was too busy to read during the load: its history follows once it is read.
automationHooks.afterReread = (id, sampleId) => {
  const timeline = createTimeline();
  return withTimeline(timeline, () => playHistory(id, sampleId, timeline));
};

// `by`: the administrator who pressed Load demo month. `read`: for the tests.
export async function loadDemoMonth(by = null, { read = readInvoiceText } = {}) {
  await resetEverything();
  // Pressing the button happens now, so this entry keeps the real time.
  await recordAudit({
    subjectKind: 'system',
    subjectId: 'demo',
    actor: by?.name || 'Demo',
    ...(by?.id ? { actorId: by.id } : {}),
    action: 'demo_loaded',
    detail: 'Everything was deleted and the demo month loaded. The audit log is kept.',
  });
  const result = await withDeadline(Date.now() + LOAD.totalMs, async () => {
    const readings = await readSamples(read);
    const timeline = createTimeline();
    return withTimeline(timeline, () => loadSamples(timeline, readings));
  });
  kickRereads({ force: true });
  return result;
}

async function loadSamples(timeline, readings) {
  const ids = {};
  const submit = async (sample) => {
    const invoice = await Invoice.create({ source: { kind: 'sample', sampleId: sample.id, filename: `${sample.invoiceNumber}.txt` }, rawText: renderInvoiceText(sample) });
    await processInvoice(invoice, { ...structuredClone(readings[sample.id]), queueNow: false });
    return invoice._id;
  };
  // Received in the order they are processed: duplicate and quantity checks look
  // only at invoices received earlier, so that order must not change.
  let last = 0;
  for (const sample of sampleInvoices) {
    last = Math.max(new Date(receivedAfter(sample.invoiceDate)).getTime(), last + 60 * 60 * 1000);
    timeline.at(new Date(last).toISOString());
    ids[sample.id] = await submit(sample);
  }
  // The copy is processed last, so it is received last too (never before a sample processed earlier).
  timeline.at(new Date(Math.max(new Date(DEMO_TIMELINE.duplicateReceived).getTime(), last + 60 * 60 * 1000)).toISOString());
  await submit(sampleInvoices.find((s) => s.id === 'clean')); // the same invoice again, to show duplicate detection

  // What people would do next. The agent approves nothing: every approval and
  // every scheduled payment below is a person's action (simulated, no money
  // moves). Skipped quietly if the invoice is not in a state that allows it
  // (for example because the reader failed).
  // The two payments are Cheque (paid outside the system), dated early in the
  // month, so the sample bank statement can match them as before. EFT, BPAY
  // and Card now go through the simulated bank on future business days:
  // schedule one from the invoice screen to see that flow.
  // A sample still waiting for the AI has its steps once it is read (afterReread, below).
  for (const sampleId of Object.keys(HISTORY)) {
    const waits = await Invoice.updateOne({ _id: ids[sampleId], 'reread.status': 'waiting' }, { $set: { 'reread.demo': sampleId } });
    if (!waits.matchedCount) await playHistory(ids[sampleId], sampleId, timeline);
  }

  const counts = {};
  for (const invoice of await Invoice.find().select('status').lean()) counts[invoice.status] = (counts[invoice.status] || 0) + 1;
  return { invoices: counts };
}
