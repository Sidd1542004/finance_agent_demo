// When an invoice the AI reader could not read is read again by it. Rules only (no
// database, no clock of its own); services/reread.js runs the queue.

// Failures that pass on their own: too busy (429), a server error, no answer in time, no
// connection. A rejected key or an unusable answer is a person's to look at, as before.
export const RETRYABLE = Object.freeze(['rate_limit', 'server', 'timeout', 'network']);
// Groq may ask for longer than our own delays (its Retry-After); never wait more than this.
export const MAX_DELAY_MS = 5 * 60 * 1000;

// The queue holds two kinds of work (`stage`): none, the invoice must be read again by the AI; and
// 'act', it is read and checked, and the agent's own steps after that (emailing the supplier,
// rejecting) are not finished: the server stopped in between, or a step failed.
export const isActing = (reread) => reread?.stage === 'act';
/** Read again by the AI and checked, but its record says it was still being read: the server stopped there. */
export const readAndChecked = (invoice) => Boolean(invoice.reread?.reading) && invoice.status !== 'processing' && !failsFallback(invoice);
/** A record that the agent's steps are about to run. It is due only if nothing clears it by then. */
export const actGuard = ({ now, delaysMs, guardMs }) => ({
  status: 'waiting',
  stage: 'act',
  attempts: 0,
  maxAttempts: delaysMs.length,
  since: new Date(now).toISOString(),
  nextAt: new Date(now + guardMs),
  leaseUntil: null,
  code: 'interrupted',
  reason: 'It was stopped before it finished.',
});
/** After failed attempt number `attempts` at the agent's own steps: when to try next, or null to give up. */
export const nextActAt = (attempts, { now, delaysMs }) => (attempts >= delaysMs.length ? null : new Date(now + delaysMs[attempts]));

export const isWaiting = (reread) => ['waiting', 'running'].includes(reread?.status);
const failsFallback = (invoice) => (invoice.checks || []).some((c) => c.id === 'ai_reader_unavailable' && c.status === 'fail');

/**
 * The invoice's `reread` after a run: a new one (it starts waiting), an ended one (the
 * reason to wait is gone), or undefined (leave what is stored).
 */
export function planReread(invoice, stored, { now, delaysMs }) {
  const waiting = isWaiting(stored) && !isActing(stored);
  const endedAt = new Date(now).toISOString();
  // Read by the AI meanwhile (someone pressed Process again), or a person corrected it.
  if (!failsFallback(invoice)) return waiting ? { ...stored, status: invoice.aiFallback ? 'cancelled' : 'done', leaseUntil: null, endedAt } : undefined;
  const { code, reason } = invoice.aiFallback;
  if (!RETRYABLE.includes(code)) return waiting ? { ...stored, status: 'cancelled', leaseUntil: null, endedAt } : undefined;
  if (waiting) return undefined; // already in the queue: its attempts and its next time stand
  return { status: 'waiting', attempts: 0, maxAttempts: delaysMs.length, since: endedAt, nextAt: new Date(now + delaysMs[0]), leaseUntil: null, code, reason };
}

/** After failed attempt number `attempts`: when to try next, or null to give up. */
export function nextAttemptAt(attempts, err, { now, delaysMs }) {
  if (!RETRYABLE.includes(err?.code) || attempts >= delaysMs.length) return null;
  return new Date(now + Math.max(delaysMs[attempts], Math.min(MAX_DELAY_MS, err.retryAfterMs || 0)));
}

/** Why the agent leaves a waiting invoice alone after all, or null: a person took it over meanwhile. */
export function takenOver(invoice, { agentId, waitingFor }) {
  if (!waitingFor.includes(invoice.status)) return 'its status changed';
  if (!failsFallback(invoice)) return 'it no longer needs the AI reader';
  if (invoice.hold && String(invoice.hold.decidedById) !== agentId) return 'a person put it on hold';
  if (invoice.correction) return 'a person asked the supplier for a corrected invoice';
  return null;
}
