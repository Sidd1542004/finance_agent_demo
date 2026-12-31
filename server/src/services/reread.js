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
// It also finishes the agent's own steps (stage 'act': email the supplier, reject) when the
// server stopped before they were done, or one failed (invoices.js runAfterAgent).
//
// Who runs it. On Vercel nothing runs between requests, so the work is done inside them:
// workQueue, called by every open page while something waits (POST /api/agent/queue) and by the
// scheduled tick. kickRereads, on every API request, also starts it in the background: on a server
// that keeps running that is enough; on Vercel it uses the time waitUntil gives, if any.

import { Invoice } from '../models/index.js';
import { AGENT_ID, AWAITING_DECISION, STATUS_LABEL, failedChecks } from '../agent/finance/lifecycle.js';
import { isActing, nextActAt, nextAttemptAt, readAndChecked, takenOver } from '../agent/finance/rereadPlan.js';
import { sampleLedger } from '../integrations/sampleLedger.js';
import { config } from '../config.js';
import { timeLeftMs, withoutDeadline } from '../llm/deadline.js';
import { estimateTokens, waitForRoomMs, withPacing } from '../llm/pace.js';
import { AGENT, done, ensureAutomation } from './automation.js';
import { automationHooks, extractor, processInvoice, readWithAi } from './invoices.js';

const LEASE_MS = 2 * 60 * 1000; // longer than one attempt can take
const ATTEMPT_MS = 60 * 1000; // an attempt is only started with this much of the request left
const LOOK_AGAIN_MS = 10 * 1000; // while waiting: an invoice queued meanwhile may be due sooner
const MAX_ROOM_WAIT_MS = 5000; // a longer wait for room in Groq's limits is not spent inside an attempt
const KICK_EVERY_MS = 3000;
const PROMPT_TOKENS = 1200; // about what the reader's instructions add to an invoice's text
const delaysMs = () => config.aiRetryDelaysSeconds.map((s) => s * 1000);
const sleepFor = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.(); // never keeps a stopping server alive
  });

// Without an AI reader only the agent's own steps can be done.
const kinds = () => (extractor.mode === 'groq' ? {} : { 'reread.stage': 'act' });
const due = (at) => ({
  ...kinds(),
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
const settle = (inv, set) => Invoice.updateOne(held(inv), { $set: Object.fromEntries(Object.entries({ leaseUntil: null, ...set }).map(([k, v]) => [`reread.${k}`, v])) });

const minutesSince = (iso, at) => Math.max(1, Math.round((at - new Date(iso)) / 60000));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const held = (inv) => ({ _id: inv._id, 'reread.status': 'running', 'reread.leaseUntil': inv.reread.leaseUntil });

/**
 * The agent's own steps on an invoice it has read and checked (automation.js afterAgent): 'acted' |
 * 'waiting' | 'gave_up'. The record stays "running" until they are finished, so a server that stops
 * half way leaves them to the next one. Every step looks first at what is already done.
 */
async function act(inv, { now }) {
  try {
    await automationHooks.afterAgent?.(inv._id);
    // The demo month's own history goes on from here (services/demo.js).
    if (inv.reread.demo) await automationHooks.afterReread?.(inv._id, inv.reread.demo);
  } catch (err) {
    const reason = String(err?.message || err).slice(0, 300);
    console.error(`The agent's next step failed for invoice ${inv._id}: ${reason}`);
    const attempts = isActing(inv.reread) ? inv.reread.attempts : 0; // the attempts at reading it do not count
    const nextAt = nextActAt(attempts, { now: now().getTime(), delaysMs: delaysMs() });
    const set = { stage: 'act', attempts, code: 'act_failed', reason };
    if (nextAt) {
      await settle(inv, { ...set, status: 'waiting', nextAt });
      return 'waiting';
    }
    const ended = await settle(inv, { ...set, status: 'gave_up', endedAt: now().toISOString() });
    if (ended.modifiedCount) {
      await ensureAutomation(inv._id);
      await done(inv, 'steps_gave_up', `Could not finish its next step on this invoice (${reason}). A person takes it from here.`);
    }
    return 'gave_up';
  }
  await settle(inv, { status: 'done', endedAt: now().toISOString() });
  return 'acted';
}

/** One attempt on a claimed invoice: 'read' | 'acted' | 'waiting' | 'gave_up' | 'cancelled'. */
async function attempt(inv, { read, now }) {
  if (isActing(inv.reread) || readAndChecked(inv)) return act(inv, { now });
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
  const taken = await Invoice.updateOne(held(inv), { $set: { 'reread.reading': true } });
  if (!taken.matchedCount) return 'cancelled'; // processed again by a person meanwhile, or deleted
  if (!resuming) {
    const event = { actor: AGENT.name, actorId: AGENT_ID, action: 'rerun', from: inv.status, to: 'processing', reason: 'The AI reader is available again.' };
    if (!(await sampleLedger.claimInvoice(String(inv._id), inv.status, { status: 'processing' }, { ...event, detail: 'Read again with the AI reader.' }))) {
      await settle(inv, { status: 'cancelled', reason: 'Not read again: its status changed.', endedAt: now().toISOString() });
      return 'cancelled';
    }
  }
  const doc = await Invoice.findById(inv._id);
  if (!doc) return 'cancelled'; // deleted meanwhile (Reset, Load demo month)
  // The agent's steps follow below, after this one is on record, so the invoice's list reads in order.
  const result = await processInvoice(doc, { reading, automate: false, fromQueue: true });
  const after = await Invoice.findById(inv._id).lean();
  if (!after) return 'cancelled';
  await ensureAutomation(inv._id);
  const problems = failedChecks(after).length;
  const where = `${STATUS_LABEL[after.status] || after.status}${after.status === 'under_review' ? ': every check passes, and a person approves it' : problems ? ` (${plural(problems, 'check')} to look at)` : ''}`;
  await done(after, 'reread', `Read it again with the AI once it was free (attempt ${attempts} of ${inv.reread.maxAttempts}) and ran the checks again. Now ${where}.`, {
    from: inv.status,
    to: after.status,
  });
  if (!result.outcome) {
    await settle(inv, { status: 'gave_up', reason: 'The agent could not finish its checks.', endedAt: now().toISOString() });
    return 'gave_up';
  }
  // Read and checked: from here a server that stops leaves only the agent's own steps.
  await Invoice.updateOne(held(inv), { $set: { 'reread.stage': 'act', 'reread.attempts': 0 } });
  await act(inv, { now });
  return 'read';
}

/** How long Groq's limits ask the next reading to wait, in ms (0: go). */
const roomMs = (inv, at) =>
  extractor.mode === 'groq' && !isActing(inv.reread)
    ? waitForRoomMs(extractor.model, PROMPT_TOKENS + estimateTokens({ messages: [{ content: inv.rawText || '' }] }), at.getTime())
    : 0;

/**
 * Do what is due, one invoice at a time (across servers too), within Groq's limits: at most `max`
 * invoices, starting none after `forMs`. Returns counts. `read`, `now`, `pacing`: for the tests.
 */
export async function runDueRereads({ read = readWithAi, now = () => new Date(), pacing = {}, max = Infinity, forMs = Infinity } = {}) {
  const out = { read: 0, acted: 0, waiting: 0, gave_up: 0, cancelled: 0 };
  const started = Date.now();
  await withPacing(
    async () => {
      for (let n = 0; n < max && Date.now() - started < forMs && timeLeftMs() > ATTEMPT_MS; n += 1) {
        const at = now();
        // Another server is on one: two at once would only use up each other's room.
        if (await Invoice.exists({ 'reread.status': 'running', 'reread.leaseUntil': { $gte: at } })) return;
        const next = await Invoice.findOne(due(at)).sort({ 'reread.nextAt': 1 }).select('reread rawText').lean();
        if (!next || roomMs(next, at) > MAX_ROOM_WAIT_MS) return; // no room yet: not an attempt
        const inv = await claim(at);
        if (!inv) return;
        try {
          out[await attempt(inv, { read, now })] += 1;
        } catch (err) {
          // Unexpected (the database, a bug): the lease runs out and it is due again, up to its attempts.
          console.error(`The agent's waiting work on invoice ${inv._id} failed: ${err?.message || err}`);
          if (inv.reread.attempts >= inv.reread.maxAttempts) await settle(inv, { status: 'gave_up', reason: 'The agent could not finish.', endedAt: now().toISOString() });
          return;
        }
      }
    },
    { maxWaitMs: MAX_ROOM_WAIT_MS, ...pacing },
  );
  return out;
}

/** Inside a request: do a little of what is due, then say what is left. { waiting, nextInMs, ... } */
export async function workQueue({ max = 1, forMs = 20000 } = {}) {
  const did = await runDueRereads({ max, forMs });
  const [waiting, at] = await Promise.all([Invoice.countDocuments({ ...kinds(), 'reread.status': { $in: ['waiting', 'running'] } }), nextDue()]);
  return { waiting, nextInMs: at === null ? null : Math.max(0, at - Date.now()), did };
}

/** When the queue next has something to do, or null. */
async function nextDue() {
  const at = (inv) => inv && new Date(inv.reread.status === 'running' ? inv.reread.leaseUntil : inv.reread.nextAt).getTime();
  const [waiting, running] = await Promise.all([
    Invoice.findOne({ ...kinds(), 'reread.status': 'waiting' })
      .sort({ 'reread.nextAt': 1 })
      .select('reread')
      .lean(),
    Invoice.findOne({ ...kinds(), 'reread.status': 'running' })
      .sort({ 'reread.leaseUntil': 1 })
      .select('reread')
      .lean(),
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
let lastKick = 0;
/** Start working through the queue in the background, if this server is not already. Never throws, never waited for. */
export function kickRereads({ force = false } = {}) {
  if (working || (!force && Date.now() - lastKick < KICK_EVERY_MS)) return;
  const waitUntil = vercelWaitUntil();
  // On Vercel, work with nothing to keep the instance awake would stop half way: requests do it (workQueue).
  if (process.env.VERCEL && !waitUntil) return;
  lastKick = Date.now();
  // On Vercel the request's own deadline still holds: the instance stops with it.
  working = (waitUntil ? work() : withoutDeadline(work))
    .catch((err) => console.error(`The agent's queue stopped: ${err?.message || err}`))
    .finally(() => {
      working = null;
    });
  waitUntil?.(working);
}

automationHooks.rereadQueued = () => kickRereads({ force: true });
