// Reading an invoice again with the AI reader, when it was too busy the first time.
//
// The rules reader stands in for a busy AI reader, and the agent does not act on such a
// reading (automation.js), so the invoice used to wait for a person. Now it waits in this
// queue first: the AI reader tries again a few times over a few minutes, further apart
// each time and never sooner than Groq asked (config.aiRetryDelaysSeconds). Once it is
// read, the checks and the agent's automations run as for any invoice. If the AI reader
// stays unavailable, a person has it, with the reason, as before.
//
// The queue is on the invoices themselves (Invoice.reread), so a restart loses nothing.
// An attempt is claimed with a lease: two servers never read the same invoice at once.
// Nothing on the invoice changes until the AI has read it. An invoice a person decided,
// held or corrected meanwhile is left alone.
//
// Who runs it: kickRereads, after an invoice is queued, when a page is opened and when
// the server starts; and the cron tick. It goes on in the background. On Vercel that is
// the time left to the request that started it (waitUntil); the next request goes on.

import { Invoice } from '../models/index.js';
import { AGENT_ID, AWAITING_DECISION, STATUS_LABEL, failedChecks } from '../agent/finance/lifecycle.js';
import { nextAttemptAt, takenOver } from '../agent/finance/rereadPlan.js';
import { sampleLedger } from '../integrations/sampleLedger.js';
import { config } from '../config.js';
import { timeLeftMs, withoutDeadline } from '../llm/deadline.js';
import { withPacing } from '../llm/pace.js';
import { AGENT, done, ensureAutomation } from './automation.js';
import { automationHooks, extractor, processInvoice, readWithAi, runHook } from './invoices.js';

const LEASE_MS = 4 * 60 * 1000; // longer than one attempt can take
const ATTEMPT_MS = 75 * 1000; // an attempt is only started with this much of the request left
const LOOK_AGAIN_MS = 10 * 1000; // while waiting: an invoice queued meanwhile may be due sooner
const delaysMs = () => config.aiRetryDelaysSeconds.map((s) => s * 1000);
const sleepFor = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.(); // never keeps a stopping server alive
  });

const due = (at) => ({
  $or: [
    { 'reread.status': 'waiting', 'reread.nextAt': { $lte: at } },
    { 'reread.status': 'running', 'reread.leaseUntil': { $lt: at } },
  ],
});

/** Take the next due invoice, or null. An expired lease (a server that stopped half way) is due again. */
const claim = (at) =>
  Invoice.findOneAndUpdate(
    due(at),
    { $set: { 'reread.status': 'running', 'reread.leaseUntil': new Date(at.getTime() + LEASE_MS) }, $inc: { 'reread.attempts': 1 } },
    { new: true, sort: { 'reread.nextAt': 1 } },
  ).lean();

/** End or reschedule the attempt this worker holds; does nothing if the lease was taken over. */
const settle = (inv, set) =>
  Invoice.updateOne(
    { _id: inv._id, 'reread.status': 'running', 'reread.leaseUntil': inv.reread.leaseUntil },
    { $set: Object.fromEntries(Object.entries({ leaseUntil: null, ...set }).map(([k, v]) => [`reread.${k}`, v])) },
  );

const minutesSince = (iso, at) => Math.max(1, Math.round((at - new Date(iso)) / 60000));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** One attempt on a claimed invoice: 'read' | 'waiting' | 'gave_up' | 'cancelled'. */
async function attempt(inv, { read, now }) {
  // Left "processing" by a worker that stopped after the AI had read it: go on from there.
  const resuming = inv.status === 'processing' && Boolean(inv.reread.reading);
  const stop = resuming ? null : takenOver(inv, { agentId: AGENT_ID, waitingFor: AWAITING_DECISION });
  if (stop) {
    await settle(inv, { status: 'cancelled', reason: `Not read again: ${stop}.`, endedAt: now().toISOString() });
    return 'cancelled';
  }
  const { attempts } = inv.reread;
  let reading;
  try {
    reading = await read(inv.rawText);
  } catch (err) {
    const reason = String(err?.message || err).slice(0, 300);
    const code = err?.code || 'error';
    const nextAt = nextAttemptAt(attempts, err, { now: now().getTime(), delaysMs: delaysMs() });
    if (nextAt) {
      await settle(inv, { status: 'waiting', nextAt, code, reason });
      return 'waiting';
    }
    const ended = await settle(inv, { status: 'gave_up', code, reason, endedAt: now().toISOString() });
    if (ended.modifiedCount) {
      await ensureAutomation(inv._id);
      await done(
        inv,
        'reread_gave_up',
        `Tried ${plural(attempts, 'more time')} over ${plural(minutesSince(inv.reread.since, now()), 'minute')} to read it with the AI, which stayed unavailable (${reason}). A person checks it against the original, or processes it again later.`,
      );
    }
    // Never left half way: the rules reader finishes it, and a person has it.
    if (resuming) await processInvoice(await Invoice.findById(inv._id));
    return 'gave_up';
  }

  // Read. Now the invoice is taken, if it is still where it was; then checked as usual.
  const held = await Invoice.updateOne({ _id: inv._id, 'reread.status': 'running', 'reread.leaseUntil': inv.reread.leaseUntil }, { $set: { 'reread.reading': true } });
  if (!held.matchedCount) return 'cancelled'; // processed again by a person meanwhile, or deleted
  if (!resuming) {
    const event = { actor: AGENT.name, actorId: AGENT_ID, action: 'rerun', from: inv.status, to: 'processing', reason: 'The AI reader is available again.' };
    if (!(await sampleLedger.claimInvoice(String(inv._id), inv.status, { status: 'processing' }, { ...event, detail: 'Read again with the AI reader.' }))) {
      await settle(inv, { status: 'cancelled', reason: 'Not read again: its status changed.', endedAt: now().toISOString() });
      return 'cancelled';
    }
  }
  const doc = await Invoice.findById(inv._id);
  if (!doc) return 'cancelled'; // deleted meanwhile (Reset, Load demo month)
  // The automations follow below, after this step is on record, so the invoice's list reads in order.
  const result = await processInvoice(doc, { reading, automate: false });
  const after = await Invoice.findById(inv._id).lean();
  if (!after) return 'cancelled';
  await ensureAutomation(inv._id);
  const problems = failedChecks(after).length;
  const where = `${STATUS_LABEL[after.status] || after.status}${after.status === 'under_review' ? ': every check passes, and a person approves it' : problems ? ` (${plural(problems, 'check')} to look at)` : ''}`;
  await done(after, 'reread', `Read it again with the AI once it was free (attempt ${attempts} of ${inv.reread.maxAttempts}) and ran the checks again. Now ${where}.`, {
    from: inv.status,
    to: after.status,
  });
  if (result.outcome) await runHook('afterAgent', inv._id);
  return 'read';
}

/**
 * Read again every invoice that is due, one at a time, within Groq's limits. Returns counts.
 * `read`, `now`, `pacing`: for the tests.
 */
export async function runDueRereads({ read = readWithAi, now = () => new Date(), pacing = {} } = {}) {
  const out = { read: 0, waiting: 0, gave_up: 0, cancelled: 0 };
  if (extractor.mode !== 'groq') return out;
  await withPacing(async () => {
    while (timeLeftMs() > ATTEMPT_MS) {
      const inv = await claim(now());
      if (!inv) return;
      try {
        out[await attempt(inv, { read, now })] += 1;
      } catch (err) {
        // Unexpected (the database, a bug): the lease runs out and it is due again, up to its attempts.
        console.error(`Reading invoice ${inv._id} again failed: ${err?.message || err}`);
        if (inv.reread.attempts >= inv.reread.maxAttempts) await settle(inv, { status: 'gave_up', reason: 'The agent could not finish.', endedAt: now().toISOString() });
        return;
      }
    }
  }, pacing);
  return out;
}

/** When the queue next has something to do, or null. */
async function nextDue() {
  const at = (inv) => inv && new Date(inv.reread.status === 'running' ? inv.reread.leaseUntil : inv.reread.nextAt).getTime();
  const [waiting, running] = await Promise.all([
    Invoice.findOne({ 'reread.status': 'waiting' }).sort({ 'reread.nextAt': 1 }).select('reread').lean(),
    Invoice.findOne({ 'reread.status': 'running' }).sort({ 'reread.leaseUntil': 1 }).select('reread').lean(),
  ]);
  const times = [at(waiting), at(running)].filter(Boolean);
  return times.length ? Math.min(...times) : null;
}

async function work() {
  for (;;) {
    await runDueRereads();
    const at = await nextDue();
    if (at === null) return;
    const wait = Math.min(LOOK_AGAIN_MS, Math.max(1000, at - Date.now()));
    if (timeLeftMs() - wait < ATTEMPT_MS) return; // the next request goes on (Vercel)
    await sleepFor(wait);
  }
}

// Vercel keeps an instance running after the answer only for promises given to waitUntil
// (this is what @vercel/functions does); elsewhere the process simply goes on.
const vercelWaitUntil = () => globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil;

let working = null;
/** Start working through the queue in the background, if this server is not already. Never throws, never waited for. */
export function kickRereads() {
  if (working || extractor.mode !== 'groq') return;
  const waitUntil = vercelWaitUntil();
  // On Vercel the request's own deadline still holds: the instance stops with it.
  working = (waitUntil ? work() : withoutDeadline(work))
    .catch((err) => console.error(`The re-read queue stopped: ${err?.message || err}`))
    .finally(() => {
      working = null;
    });
  waitUntil?.(working);
}

automationHooks.rereadQueued = () => kickRereads();
