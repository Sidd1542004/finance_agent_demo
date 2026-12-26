// Where Simple mode is, in the address bar: ?view=simple&screen=review&id=<invoice>&step=2.
// Back and forward in the browser move between wizard steps; a reload stays put.
// Only these keys are used (screen, id, abn, step, and source=mailbox for the add
// wizard); other parameters in the address are left alone.
// Given the person, a screen their role may not use (see mayOpenScreen) opens the dashboard.

import { mayOpenScreen } from './dashboard.js';

export const SCREENS = [
  'home',
  'add',
  'review',
  'invoices', // the invoices page: the queue, then every invoice (search, status)
  'invoice', // one invoice's page: findings, history, More actions (id)
  'payments', // the payment run wizard
  'scheduled', // scheduled payments: reschedule, cancel, record, notices
  'payment-history', // every payment by status, with its detail and notices
  'suppliers', // suppliers and their bank details
  'bank-change', // a bank-detail change waiting for approval (abn)
  'propose-bank', // propose new bank details (abn)
  'emails', // supplier emails: the list, samples, paste
  'email', // one supplier email (id)
  'reconcile', // bank reconciliation, one line at a time
  'reports', // the month-end report and the daily summary
  'problems', // the problems caught before payment, by value (from Home's key figure)
];
const NEEDS_ID = ['review', 'email', 'invoice'];
const NEEDS_ABN = ['bank-change', 'propose-bank'];
const KEEPS_ID = ['review', 'add', 'email', 'invoice'];

/**
 * The Simple mode route in a query string: { screen, id, step, abn?, source? } (step counts from 1).
 * With `user`, a screen that person's role may not use is the dashboard instead.
 */
export function parseRoute(search, user) {
  const q = new URLSearchParams(search || '');
  const known = SCREENS.includes(q.get('screen')) ? q.get('screen') : 'home';
  const asked = user !== undefined && !mayOpenScreen(user, known) ? 'home' : known;
  const id = /^[a-f0-9]{24}$/i.test(q.get('id') || '') ? q.get('id') : null;
  const abn = /^\d{11}$/.test(q.get('abn') || '') ? q.get('abn') : null;
  // A review or an email needs its record, a bank-detail screen its supplier; without one, home.
  const screen = (NEEDS_ID.includes(asked) && !id) || (NEEDS_ABN.includes(asked) && !abn) ? 'home' : asked;
  const step = screen === 'home' ? 1 : Math.max(1, Math.min(9, Number.parseInt(q.get('step'), 10) || 1));
  // The add wizard keeps the invoice it added (its result step survives a reload), and may
  // start with the mailbox check (the dashboard's "Check the mailbox").
  const source = screen === 'add' && q.get('source') === 'mailbox' ? 'mailbox' : null;
  return {
    screen,
    id: KEEPS_ID.includes(screen) ? id : null,
    step,
    ...(NEEDS_ABN.includes(screen) ? { abn } : {}),
    ...(source ? { source } : {}),
  };
}

/** The query string for a route, keeping any other parameters already there. */
export function routeSearch({ screen = 'home', id = null, step = 1, source = null, abn = null } = {}, current = '') {
  const q = new URLSearchParams(current || '');
  for (const k of ['view', 'screen', 'id', 'step', 'source', 'abn']) q.delete(k);
  q.set('view', 'simple');
  if (screen !== 'home') q.set('screen', screen);
  if (id) q.set('id', id);
  if (abn && NEEDS_ABN.includes(screen)) q.set('abn', abn);
  if (screen !== 'home' && step > 1) q.set('step', String(step));
  if (screen === 'add' && source === 'mailbox') q.set('source', 'mailbox');
  return `?${q.toString()}`;
}

/** Is the address asking for Simple mode (or Full view)? null when it says neither. */
export function viewInAddress(search) {
  const v = new URLSearchParams(search || '').get('view');
  return v === 'simple' || v === 'full' ? v : null;
}

/** The person's remembered choice, per account (a convenience only: it may be missing). */
export const viewKey = (userId) => `foa:view:${userId}`;
export function rememberedView(userId, storage = globalThis.localStorage) {
  try {
    const v = storage?.getItem(viewKey(userId));
    return v === 'full' || v === 'simple' ? v : null;
  } catch {
    return null;
  }
}
export function rememberView(userId, view, storage = globalThis.localStorage) {
  try {
    storage?.setItem(viewKey(userId), view);
  } catch {
    /* private window or blocked storage: the choice is just not remembered */
  }
}
