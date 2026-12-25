// The Simple-mode shell's search ("Search screens and actions", the / key): the screens
// and actions this person may use, and the matches for what they type. Pure, so the
// tests can check it per role. A screen is offered only when mayOpenScreen allows it,
// the same rule as the sidebar and the ?screen= guard; the server still checks every call.

import { hasRole } from '../format.js';
import { navItems, mayOpenScreen } from './dashboard.js';
import { canCheckMailbox } from './mailbox.js';

/**
 * [{ id, label, kind: 'Screen' | 'Action', words, target }]. target is one of
 * { screen, source? } (a Simple screen), { full: tab } (Full view, administrators),
 * { view: 'full' } or { ask: true } (open Ask the agent).
 */
export function searchEntries(user, { fullAllowed = false } = {}) {
  const out = navItems(user)
    .filter((n) => !n.full || fullAllowed)
    .map((n) => ({ id: `nav-${n.key}`, label: n.label, kind: 'Screen', words: n.key, target: n.full ? { full: n.full } : { screen: n.screen } }));
  const action = (id, label, target, words = '') => out.push({ id, label, kind: 'Action', words, target });
  if (hasRole(user, 'reviewer')) action('add', 'Add an invoice', { screen: 'add' }, 'upload paste new invoice pdf');
  if (canCheckMailbox(user)) action('mailbox', 'Check the mailbox', { screen: 'add', source: 'mailbox' }, 'email inbox sync gmail import');
  if (hasRole(user, 'payer')) action('pay', 'Schedule payments (payment run)', { screen: 'payments' }, 'pay run eft cheque');
  if (hasRole(user, 'payer', 'approver')) action('history', 'Payment history', { screen: 'payment-history' }, 'paid failed payments');
  if (hasRole(user, 'payer', 'approver')) action('match', 'Match bank statement lines', { screen: 'reconcile' }, 'reconcile bank statement');
  if (hasRole(user, 'approver', 'admin')) action('report', 'Generate the month-end report', { screen: 'reports' }, 'month end report close');
  action('problems', 'Problems caught, by value', { screen: 'problems' }, 'checks held back issues');
  action('ask', 'Ask the agent', { ask: true }, 'question chat help overdue');
  if (fullAllowed) {
    action('full', 'Switch to Full view', { view: 'full' }, 'full view every screen');
    action('users', 'Users and access requests', { full: 'admin' }, 'admin accounts roles request access');
  }
  return out.filter((e) => !e.target.screen || mayOpenScreen(user, e.target.screen));
}

/** The entries that match every word typed (label, kind and keywords), in their order; all of them when nothing is typed. */
export function matchEntries(entries, query) {
  const words = String(query || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return entries;
  return entries.filter((e) => {
    const text = `${e.label} ${e.kind} ${e.words}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** Should the / key focus the search here? Not while the person is typing in a field. */
export function slashFocuses(event) {
  if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return false;
  const t = event.target;
  const tag = (t?.tagName || '').toLowerCase();
  return !(tag === 'input' || tag === 'textarea' || tag === 'select' || t?.isContentEditable);
}
