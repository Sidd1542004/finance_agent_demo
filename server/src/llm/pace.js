// Keeping within Groq's rate limits. Groq says on every answer what the limit is and what
// is left of it this minute (x-ratelimit-limit-tokens, x-ratelimit-remaining-tokens), so
// nothing about a plan is written here: the free tier waits, a paid one hardly does.
//
// Only work that can wait is paced: whatever runs inside withPacing (Load demo month, and
// the queue that reads invoices again with the AI). Every Groq call made inside it, the
// reading of an invoice and the drafting of a supplier email alike, waits until there is
// room for it. A person's own upload or question never waits here.

import { AsyncLocalStorage } from 'node:async_hooks';
import { timeLeftMs } from './deadline.js';

const store = new AsyncLocalStorage();
const meters = new Map(); // per model, per server instance: { limit, remaining, at, blockedUntil, lastCall }

const MINUTE = 60000;
const CHARS_PER_TOKEN = 3.6;
const ANSWER_TOKENS = 900; // an invoice's answer, when the call sets no cap
export const PACE = {
  gapMs: 2100, // under 30 requests a minute, the free tier's limit
  maxWaitMs: 65000, // a longer block (the daily limit) is not waited out here
  reserveMs: 20000, // left in the request for the call itself and what follows
};

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const meterOf = (model) => {
  if (!meters.has(model)) meters.set(model, { limit: null, remaining: null, at: 0, blockedUntil: 0, lastCall: -Infinity });
  return meters.get(model);
};
const clock = () => (store.getStore()?.now || Date.now)();

/** Run `fn` with every Groq call in it paced. `sleep` and `now`: for the tests. */
export const withPacing = (fn, options = {}) => store.run({ ...PACE, sleep: sleepFor, now: Date.now, ...options }, fn);

/** Is this work paced? Then a pause after a refusal is waited out, not answered with a fallback. */
export const isPaced = () => Boolean(store.getStore());

/** About how many tokens a call will count for: what is sent, and the answer. */
export function estimateTokens(body) {
  const sent = JSON.stringify(body?.messages || '').length / CHARS_PER_TOKEN;
  return Math.ceil(sent + (Number(body?.max_completion_tokens) || ANSWER_TOKENS));
}

/** What an answer (or a refusal) said about the limit. */
export function noteLimits(model, headers, { blockedMs = null } = {}) {
  const m = meterOf(model);
  const at = clock();
  const read = (name) => {
    const v = headers?.get?.(name);
    const n = v === null || v === undefined || v === '' ? NaN : Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const limit = read('x-ratelimit-limit-tokens');
  const remaining = read('x-ratelimit-remaining-tokens');
  if (limit > 0 && remaining !== null) Object.assign(m, { limit, remaining, at });
  if (blockedMs > 0) m.blockedUntil = Math.max(m.blockedUntil, at + blockedMs);
}

/** How long until a call of `tokens` fits, in ms (0: now). */
export function waitForRoomMs(model, tokens, now, gapMs = PACE.gapMs) {
  const m = meterOf(model);
  let wait = Math.max(0, m.lastCall + gapMs - now, m.blockedUntil - now);
  if (m.limit) {
    // The allowance refills evenly over the minute.
    const have = Math.min(m.limit, m.remaining + ((now - m.at) * m.limit) / MINUTE);
    const need = Math.min(m.limit, tokens);
    if (have < need) wait = Math.max(wait, Math.ceil(((need - have) * MINUTE) / m.limit));
  }
  return wait;
}

/** Inside withPacing: wait until there is room for this call (if the request has the time). Otherwise nothing. */
export async function awaitRoom(model, body) {
  const pace = store.getStore();
  if (!pace) return;
  const wait = waitForRoomMs(model, estimateTokens(body), pace.now(), pace.gapMs);
  if (wait > 0 && wait <= pace.maxWaitMs && timeLeftMs(pace.now()) - wait >= pace.reserveMs) await pace.sleep(wait);
  meterOf(model).lastCall = pace.now();
}

/** For tests. */
export const resetPace = () => meters.clear();
