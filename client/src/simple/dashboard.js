// Simple mode's dashboard, "Command centre" (the approved Option A design): a
// greeting with the date and the two quick actions, four key figures, the
// decisions waiting for this person with what the agent found, and on the right
// the problems caught by value, the bank statement and the payments due in 7
// days. Everything comes from GET /api/my-tasks (server/src/services/myTasks.js
// `dashboard`); nothing here decides anything. createElement, so the client
// tests can render it in Node.

import React from 'react';
import { hasRole, ROLE_LABEL } from '../format.js';
import { homeCards, greeting } from './home.js';
import { canCheckMailbox } from './mailbox.js';

const h = React.createElement;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const money = (n, currency = 'AUD') =>
  Number.isFinite(n) ? `${currency || 'AUD'} ${Number(n).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
const shortDay = (iso) => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }) : '');

/**
 * The navigation, by role: what this person can use, nothing else.
 * Each item opens its Simple-mode page (`screen`).
 */
export const NAV = Object.freeze([
  { key: 'dashboard', label: 'Dashboard', roles: null, screen: 'home' },
  { key: 'invoices', label: 'Invoices', roles: ['reviewer', 'approver', 'payer'], screen: 'invoices' },
  { key: 'payments', label: 'Payments', roles: ['payer', 'approver'], screen: 'scheduled' },
  { key: 'suppliers', label: 'Suppliers', roles: null, screen: 'suppliers' },
  { key: 'reconciliation', label: 'Reconciliation', roles: ['payer', 'approver'], screen: 'reconcile' },
  { key: 'reports', label: 'Reports', roles: ['approver', 'admin'], screen: 'reports' },
]);
export const navItems = (user) => NAV.filter((n) => !n.roles || hasRole(user, ...n.roles));

/** The person's main role, for the header ("Approver"). */
export function roleLabel(user) {
  const order = ['admin', 'approver', 'payer', 'reviewer'];
  const r = order.find((x) => (user?.roles || []).includes(x));
  return r ? ROLE_LABEL[r] || r : 'No role yet';
}
export const initials = (name) =>
  String(name || '?')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');

export function longDate(now = new Date()) {
  return now.toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

/** The four key figures: [{ key, label, value, note, tone }]. */
export function keyFigures(d) {
  if (!d) return [];
  const hours = d.handled?.hoursSavedEstimate || 0;
  return [
    {
      key: 'overdue',
      label: 'Overdue',
      value: d.overdue.count ? money(d.overdue.amount) : 'Nothing overdue',
      note: d.overdue.count ? `${plural(d.overdue.count, 'invoice')}, oldest due ${shortDay(d.overdue.oldestDue)}` : 'Every invoice is within its terms.',
      tone: d.overdue.count ? 'bad' : 'plain',
    },
    {
      key: 'waiting',
      label: 'Waiting for a decision',
      value: plural(d.waiting.count, 'invoice'),
      note: d.waiting.count ? `${d.waiting.ready} ready to approve, ${d.waiting.needLook} need a look` : 'Nothing is waiting for you.',
      tone: 'plain',
    },
    {
      key: 'problems',
      label: 'Problems caught before payment',
      value: money(d.problems.value),
      note: `${plural(d.problems.invoices, 'invoice')} held back by the checks`,
      tone: d.problems.invoices ? 'warn' : 'plain',
    },
    {
      key: 'handled',
      label: 'Handled by the agent this month',
      value: hours >= 1 ? `About ${Math.round(hours)} hour${Math.round(hours) === 1 ? '' : 's'} saved` : `About ${Math.round(hours * 60)} minutes saved`,
      note: `${plural(d.handled.checked, 'invoice')} read and checked (estimate: ${d.handled.minutesPerInvoice} minutes per invoice)`,
      tone: 'navy',
    },
  ];
}

/** The bars of "Problems caught, by value": the largest is the full width. */
export function problemBars(byType = []) {
  const rows = [...byType].sort((a, b) => b.value - a.value);
  const max = Math.max(0, ...rows.map((r) => r.value));
  return rows.map((r) => ({
    id: r.id,
    label: r.invoices > 1 ? `${r.label} (${r.invoices})` : r.label,
    value: r.value,
    pct: max ? Math.max(4, Math.round((r.value / max) * 100)) : 0,
  }));
}

/** Tasks beyond invoices that wait for this person (supplier emails, queries, bank changes, payments, bank lines). */
export const otherTasks = (data) => homeCards(data).filter((c) => c.key !== 'invoices');

function Figure({ f }) {
  return h(
    'div',
    { className: `cc-figure cc-figure-${f.tone}`, 'data-figure': f.key },
    h('span', { className: 'cc-figure-label' }, f.label),
    h('span', { className: 'cc-figure-value' }, f.value),
    h('span', { className: 'cc-figure-note' }, f.note),
  );
}

/**
 * How the decisions table is split. Approvers: "Ready to approve" first (the agent found
 * nothing: their main task), then the ones that need a look. Everyone else: one list.
 */
export function decisionGroups(rows = [], user = null) {
  if (!hasRole(user, 'approver')) return [{ key: 'all', title: 'Decisions waiting for you', rows }];
  const ready = rows.filter((r) => r.found?.tone === 'ready');
  const look = rows.filter((r) => r.found?.tone !== 'ready');
  return [
    { key: 'ready', title: `Ready to approve${ready.length ? ` (${ready.length})` : ''}`, rows: ready, empty: 'Nothing is ready to approve right now.' },
    ...(look.length ? [{ key: 'look', title: `Needs a look first (${look.length})`, rows: look }] : []),
  ];
}

export function Decisions({ rows, user = null, onReview, onReviewAll }) {
  const groups = decisionGroups(rows, user);
  return h(
    'section',
    { className: 'cc-card cc-decisions', 'aria-labelledby': 'cc-decisions-title' },
    h(
      'div',
      { className: 'cc-card-head' },
      h('h2', { id: 'cc-decisions-title' }, groups[0].title),
      rows.length ? h('button', { type: 'button', className: 'cc-link', onClick: onReviewAll }, 'Review all in order') : null,
    ),
    rows.length
      ? groups.map((g, i) =>
          h(
            React.Fragment,
            { key: g.key },
            i > 0 ? h('h3', { className: 'cc-subhead', 'data-group': g.key }, g.title) : null,
            g.rows.length ? h(DecisionTable, { rows: g.rows, onReview, group: g.key }) : h('p', { className: 'cc-muted', 'data-group': g.key }, g.empty),
          ),
        )
      : h('p', { className: 'cc-empty', role: 'status' }, 'All clear: nothing is waiting for your decision.'),
  );
}

function DecisionTable({ rows, onReview, group }) {
  return h(
    'div',
    { className: 'cc-table-wrap', 'data-group': group },
    h(
      'table',
      { className: 'cc-table' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', { scope: 'col' }, 'Invoice'),
          h('th', { scope: 'col' }, 'Supplier'),
          h('th', { scope: 'col', className: 'cc-num' }, 'Amount'),
          h('th', { scope: 'col' }, 'What the agent found'),
          h('th', { scope: 'col' }, h('span', { className: 'sr-only' }, 'Action')),
        ),
      ),
      h(
        'tbody',
        null,
        rows.map((r) =>
          h(
            'tr',
            { key: r.id, 'data-invoice': r.invoiceNumber || r.id },
            h('td', { className: 'cc-strong' }, r.invoiceNumber || 'No number'),
            h('td', null, r.supplier || 'Unknown supplier'),
            h('td', { className: 'cc-num' }, money(r.amount, r.currency)),
            h(
              'td',
              null,
              h('span', { className: `cc-chip cc-chip-${r.found.tone}` }, r.found.label, r.found.more ? h('span', { className: 'cc-chip-more' }, ` +${r.found.more}`) : null),
            ),
            h(
              'td',
              { className: 'cc-action' },
              h('button', { type: 'button', className: 'cc-btn cc-btn-small', onClick: () => onReview(r.id), 'aria-label': `Review ${r.invoiceNumber || 'invoice'}` }, 'Review'),
            ),
          ),
        ),
      ),
    ),
  );
}

/** The administrator's "Handled by the agent today" rows: [{ key, label, value }]. */
export function agentTodayRows(t) {
  if (!t) return [];
  return [
    { key: 'scheduled', label: 'Payments scheduled', value: t.scheduled },
    { key: 'duplicates', label: 'Rejected as duplicates', value: t.duplicates },
    { key: 'emailed', label: 'Suppliers emailed', value: t.emailed },
    { key: 'released', label: 'Ready to approve after a re-check', value: t.released },
    { key: 'unmatched', label: 'Rejected: no supplier or purchase order', value: t.unmatched },
  ];
}

function AgentTodayCard({ today }) {
  return h(
    'section',
    { className: 'cc-card cc-side cc-agent-today', 'aria-labelledby': 'cc-agent-title' },
    h('h2', { id: 'cc-agent-title' }, 'Handled by the agent today'),
    h(
      'ul',
      { className: 'cc-list' },
      agentTodayRows(today).map((r) => h('li', { key: r.key, 'data-count': r.key }, h('span', null, r.label), h('strong', { className: 'cc-list-right' }, String(r.value)))),
    ),
    h('p', { className: 'cc-muted' }, 'Every one is in the audit trail as done by “Agent”, and on the invoice.'),
  );
}

function UnscheduledCard({ items, onReview }) {
  return h(
    'section',
    { className: 'cc-card cc-side cc-unscheduled', 'aria-labelledby': 'cc-unscheduled-title' },
    h('h2', { id: 'cc-unscheduled-title' }, 'Payments the agent couldn’t schedule'),
    items.length
      ? h(
          'ul',
          { className: 'cc-list' },
          items.map((i) =>
            h(
              'li',
              { key: i.id, 'data-invoice': i.invoiceNumber || i.id },
              h('span', null, h('strong', null, i.invoiceNumber || 'Invoice'), ` ${i.supplier || ''}`, h('br'), h('span', { className: 'cc-muted' }, i.reason)),
              h(
                'span',
                { className: 'cc-list-right' },
                money(i.amount, i.currency),
                h('br'),
                h('button', { type: 'button', className: 'cc-link', onClick: () => onReview(i.id, 'invoice') }, 'Open'),
              ),
            ),
          ),
        )
      : h('p', { className: 'cc-muted' }, 'None: every approved payment the agent tried was scheduled.'),
  );
}

function ProblemsByValue({ byType }) {
  const bars = problemBars(byType);
  return h(
    'section',
    { className: 'cc-card cc-side', 'aria-labelledby': 'cc-problems-title' },
    h('h2', { id: 'cc-problems-title' }, 'Problems caught, by value'),
    bars.length
      ? bars.map((b) =>
          h(
            'div',
            { key: b.id, className: 'cc-bar' },
            h('div', { className: 'cc-bar-row' }, h('span', null, b.label), h('strong', null, money(b.value))),
            h('div', { className: 'cc-bar-track', 'aria-hidden': 'true' }, h('div', { className: 'cc-bar-fill', style: { width: `${b.pct}%` } })),
          ),
        )
      : h('p', { className: 'cc-muted' }, 'No problems caught in this period.'),
  );
}

function BankCard({ bank, onOpen }) {
  return h(
    'section',
    { className: 'cc-card cc-side', 'aria-labelledby': 'cc-bank-title' },
    h('h2', { id: 'cc-bank-title' }, 'Bank statement'),
    h(
      'p',
      null,
      bank.unmatched
        ? `${plural(bank.unmatched, 'statement line doesn’t', 'statement lines don’t')} match a payment yet. The agent has a suggestion where it found one.`
        : bank.statements
          ? 'Every statement line is matched.'
          : 'No bank statement has been added yet.',
    ),
    h('button', { type: 'button', className: 'cc-btn cc-btn-small', onClick: onOpen }, bank.unmatched ? 'Match the lines' : 'Open reconciliation'),
  );
}

function PaymentsCard({ p }) {
  return h(
    'section',
    { className: 'cc-card cc-side', 'aria-labelledby': 'cc-pay-title' },
    h('h2', { id: 'cc-pay-title' }, 'Payments in the next 7 days'),
    p.count
      ? h(
          React.Fragment,
          null,
          h('p', null, `${plural(p.count, 'approved invoice')}, ${money(p.total)} in all (overdue ones included).`),
          h(
            'ul',
            { className: 'cc-list' },
            p.items
              .slice(0, 5)
              .map((i) =>
                h(
                  'li',
                  { key: i.id },
                  h('span', null, h('strong', null, i.invoiceNumber || 'Invoice'), ` ${i.supplier || ''}`),
                  h('span', { className: 'cc-list-right' }, money(i.amount, i.currency), h('br'), h('span', { className: 'cc-muted' }, `due ${shortDay(i.dueDate)}`)),
                ),
              ),
          ),
        )
      : h('p', null, 'No approved invoice is due. Payments appear here once an approver signs off.'),
  );
}

function OtherTasks({ tasks, onOpen }) {
  if (!tasks.length) return null;
  return h(
    'section',
    { className: 'cc-card cc-side', 'aria-labelledby': 'cc-other-title' },
    h('h2', { id: 'cc-other-title' }, 'Also waiting for you'),
    h(
      'ul',
      { className: 'cc-list' },
      tasks.map((c) =>
        h(
          'li',
          { key: c.key, className: `cc-task simple-card-${c.key}` },
          h('span', null, h('strong', null, c.title), h('br'), h('span', { className: 'cc-muted' }, c.sentence)),
          h('button', { type: 'button', className: 'cc-btn cc-btn-small', onClick: () => onOpen(c) }, c.action),
        ),
      ),
    ),
  );
}

/**
 * The dashboard. onReview(id), onReviewAll(), onAdd(), onMailbox(), onOpen(card)
 * (a task beyond invoices), onBank() (the bank statement card), onOpenInvoice(id) (an
 * invoice's page: the administrator's "Payments the agent couldn't schedule").
 */
export function Dashboard({
  data,
  user,
  now = new Date(),
  onReview = () => {},
  onReviewAll = () => {},
  onAdd = () => {},
  onMailbox = () => {},
  onOpen = () => {},
  onBank = () => {},
  onOpenInvoice = () => {},
}) {
  const d = data?.dashboard;
  if (!d) return h('p', { className: 'hint' }, 'Loading your dashboard…');
  return h(
    'div',
    { className: 'cc simple-home' },
    h(
      'section',
      { className: 'cc-hello' },
      h('div', { className: 'cc-hello-text' }, h('span', { className: 'cc-date' }, longDate(now)), h('h1', null, greeting(user?.name, now.getHours()))),
      h(
        'div',
        { className: 'cc-hello-actions' },
        canCheckMailbox(user) ? h('button', { type: 'button', className: 'cc-btn', onClick: onMailbox }, 'Check the mailbox') : null,
        hasRole(user, 'reviewer') ? h('button', { type: 'button', className: 'cc-btn cc-btn-primary', onClick: onAdd }, 'Add an invoice') : null,
      ),
    ),
    data.briefing ? h('p', { className: 'cc-briefing' }, data.briefing.text) : null,
    h(
      'section',
      { className: 'cc-figures', 'aria-label': 'Key figures' },
      keyFigures(d).map((f) => h(Figure, { key: f.key, f })),
    ),
    h(
      'div',
      { className: 'cc-columns' },
      h(Decisions, { rows: d.decisions, user, onReview, onReviewAll }),
      h(
        'aside',
        { className: 'cc-aside' },
        d.agentToday ? h(AgentTodayCard, { today: d.agentToday }) : null,
        d.unscheduled ? h(UnscheduledCard, { items: d.unscheduled, onReview: onOpenInvoice }) : null,
        h(OtherTasks, { tasks: otherTasks(data), onOpen }),
        h(ProblemsByValue, { byType: d.problems.byType }),
        d.bank ? h(BankCard, { bank: d.bank, onOpen: onBank }) : null,
        d.payments7 ? h(PaymentsCard, { p: d.payments7 }) : null,
      ),
    ),
  );
}

/** The header's navigation for Simple mode (createElement, so the tests can render it). */
export function SimpleNav({ user, active = 'dashboard', onPick = () => {} }) {
  return h(
    'nav',
    { className: 'cc-nav', 'aria-label': 'Main' },
    navItems(user).map((n) =>
      h('button', { key: n.key, type: 'button', className: 'cc-nav-item', 'aria-current': n.key === active ? 'page' : undefined, onClick: () => onPick(n) }, n.label),
    ),
  );
}

// Which nav item a Simple-mode screen belongs to (for the header's highlight).
const SCREEN_NAV = {
  home: 'dashboard',
  invoices: 'invoices',
  review: 'invoices',
  invoice: 'invoices',
  add: 'invoices',
  emails: 'invoices',
  email: 'invoices',
  payments: 'payments',
  scheduled: 'payments',
  'payment-history': 'payments',
  suppliers: 'suppliers',
  'bank-change': 'suppliers',
  'propose-bank': 'suppliers',
  reconcile: 'reconciliation',
  reports: 'reports',
};
export const navKeyFor = (screen) => SCREEN_NAV[screen] || 'dashboard';

/**
 * May this person open a Simple-mode screen? The same roles as its nav item, so a typed
 * address (?screen=reports for a payer) cannot reach a page the nav does not offer.
 * This only decides what to show: the server checks every call itself.
 */
export function mayOpenScreen(user, screen) {
  const item = NAV.find((n) => n.key === navKeyFor(screen));
  return !item?.roles || hasRole(user, ...item.roles);
}
