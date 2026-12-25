// Simple mode's Home: a navy hero (the date, the greeting, the person's summary
// sentence with what else waits for them, and their main actions), one row of four
// key figures, a line for anything that needs acting on (bank lines, payments the
// agent could not schedule), then two columns: the decisions waiting for this person
// with what the agent found, and at most two cards ("Handled by the agent today",
// "Payments in the next 7 days"). "Problems caught, by value" has its own screen.
// Also the sidebar's navigation, by role, with the count badges. Everything comes from
// GET /api/my-tasks (server/src/services/myTasks.js `dashboard`); nothing here decides
// anything. createElement, so the client tests can render it in Node.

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
 * Each item opens its Simple-mode page (`screen`), or for administrators a Full view
 * screen (`full`). `badge`: the /api/my-tasks count shown next to it.
 */
export const NAV = Object.freeze([
  { key: 'dashboard', label: 'Home', roles: null, screen: 'home', icon: 'home' },
  { key: 'invoices', label: 'Invoices', roles: ['reviewer', 'approver', 'payer'], screen: 'invoices', icon: 'invoice', badge: 'invoices' },
  { key: 'payments', label: 'Payments', roles: ['payer', 'approver'], screen: 'scheduled', icon: 'payment', badge: 'payments' },
  { key: 'emails', label: 'Supplier emails', roles: ['reviewer', 'approver', 'payer'], screen: 'emails', icon: 'mail', badge: 'supplierEmails' },
  { key: 'reconciliation', label: 'Bank reconciliation', roles: ['payer', 'approver'], screen: 'reconcile', icon: 'bank', badge: 'bankLines' },
  { key: 'reports', label: 'Month-end report', roles: ['approver', 'admin'], screen: 'reports', icon: 'report' },
  { key: 'suppliers', label: 'Suppliers', roles: null, screen: 'suppliers', icon: 'supplier', badge: 'bankChanges' },
  { key: 'settings', label: 'Settings', roles: ['admin'], screen: null, full: 'settings', icon: 'settings' },
]);
export const navItems = (user) => NAV.filter((n) => !n.roles || hasRole(user, ...n.roles));

/** The sidebar's count badges, from /api/my-tasks: { navKey: count } (only counts above 0). */
export function navBadges(data) {
  const t = data?.tasks || {};
  const out = {};
  for (const n of NAV) if (n.badge && t[n.badge]?.count > 0) out[n.key] = t[n.badge].count;
  return out;
}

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

function Figure({ f, onProblems }) {
  return h(
    'div',
    { className: `cc-figure cc-figure-${f.tone}`, 'data-figure': f.key },
    h('span', { className: 'cc-figure-label' }, f.label),
    h('span', { className: 'cc-figure-value' }, f.value),
    h('span', { className: 'cc-figure-note' }, f.note),
    f.key === 'problems' && onProblems ? h('button', { type: 'button', className: 'cc-link cc-figure-link', onClick: onProblems }, 'See them by value') : null,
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

/** "Payments the agent couldn't schedule": one alert line, opened to see which and why. Only when there is one. */
function UnscheduledAlert({ items, onOpenInvoice }) {
  return h(
    'details',
    { className: 'cc-alert cc-unscheduled' },
    h(
      'summary',
      null,
      h('span', { className: 'cc-alert-dot', 'aria-hidden': 'true' }),
      h('span', { className: 'cc-alert-text' }, h('strong', null, 'Payments the agent couldn’t schedule: '), plural(items.length, 'approved invoice'), ' need a person.'),
      h('span', { className: 'cc-alert-link' }, 'See which'),
    ),
    h(
      'ul',
      { className: 'cc-list cc-alert-list' },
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
            h('button', { type: 'button', className: 'cc-link', onClick: () => onOpenInvoice(i.id), 'aria-label': `Open ${i.invoiceNumber || 'the invoice'}` }, 'Open'),
          ),
        ),
      ),
    ),
  );
}

export function ProblemsByValue({ byType }) {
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

/** The bank statement, as one alert line: only when lines are waiting for a match. */
function BankAlert({ bank, onOpen }) {
  return h(
    'div',
    { className: 'cc-alert cc-bank-alert', role: 'note' },
    h('span', { className: 'cc-alert-dot', 'aria-hidden': 'true' }),
    h(
      'span',
      { className: 'cc-alert-text' },
      `${plural(bank.unmatched, 'statement line doesn’t', 'statement lines don’t')} match a payment yet. The agent has a suggestion where it found one.`,
    ),
    h('button', { type: 'button', className: 'cc-btn cc-btn-small', onClick: onOpen }, 'Match the lines'),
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

/** "Also waiting for you", in the hero: one button per kind of task beyond invoices, with its count. */
function AlsoWaiting({ tasks, onOpen }) {
  if (!tasks.length) return null;
  return h(
    'div',
    { className: 'cc-also' },
    h('span', { id: 'cc-other-title', className: 'cc-also-title' }, 'Also waiting for you:'),
    h(
      'ul',
      { className: 'cc-also-list', 'aria-labelledby': 'cc-other-title' },
      tasks.map((c) =>
        h(
          'li',
          { key: c.key },
          h(
            'button',
            { type: 'button', className: `cc-task simple-card-${c.key}`, onClick: () => onOpen(c), title: c.sentence },
            h('span', null, c.title),
            h('span', { className: 'cc-task-count' }, String(c.count)),
            h('span', { className: 'sr-only' }, `. ${c.sentence} ${c.action}.`),
          ),
        ),
      ),
    ),
  );
}

/**
 * The dashboard. onReview(id), onReviewAll(), onAdd(), onMailbox(), onOpen(card)
 * (a task beyond invoices), onBank() (bank lines to match), onOpenInvoice(id) (an
 * invoice's page: "Payments the agent couldn't schedule"), onProblems() (the problems
 * by value), onPayments() (the payer's payment run).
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
  onProblems = null,
  onPayments = null,
}) {
  const d = data?.dashboard;
  if (!d) return h('p', { className: 'hint' }, 'Loading your dashboard…');
  const reviewer = hasRole(user, 'reviewer');
  const toSchedule = data?.tasks?.payments?.count || 0;
  const actions = [
    canCheckMailbox(user) ? h('button', { key: 'mail', type: 'button', className: 'cc-btn cc-btn-hero', onClick: onMailbox }, 'Check the mailbox') : null,
    reviewer ? h('button', { key: 'add', type: 'button', className: 'cc-btn cc-btn-primary', onClick: onAdd }, 'Add an invoice') : null,
    !reviewer && d.decisions.length ? h('button', { key: 'rev', type: 'button', className: 'cc-btn cc-btn-primary', onClick: onReviewAll }, 'Start with the first invoice') : null,
    !reviewer && onPayments && hasRole(user, 'payer') && toSchedule
      ? h('button', { key: 'pay', type: 'button', className: d.decisions.length ? 'cc-btn cc-btn-hero' : 'cc-btn cc-btn-primary', onClick: onPayments }, 'Schedule payments')
      : null,
  ].filter(Boolean);
  const unscheduled = d.unscheduled?.length ? d.unscheduled : null;
  const bankWaiting = d.bank?.unmatched > 0 ? d.bank : null;
  const aside = [d.agentToday ? h(AgentTodayCard, { key: 'agent', today: d.agentToday }) : null, d.payments7 ? h(PaymentsCard, { key: 'pay', p: d.payments7 }) : null].filter(
    Boolean,
  );
  return h(
    'div',
    { className: 'cc simple-home' },
    h(
      'section',
      { className: 'cc-hello', 'aria-label': 'Today' },
      h(
        'div',
        { className: 'cc-hello-text' },
        h('span', { className: 'cc-date' }, longDate(now)),
        h('h1', null, greeting(user?.name, now.getHours())),
        data.briefing ? h('p', { className: 'cc-briefing' }, data.briefing.text) : null,
        h(AlsoWaiting, { tasks: otherTasks(data), onOpen }),
      ),
      actions.length ? h('div', { className: 'cc-hello-actions' }, actions) : null,
    ),
    h(
      'section',
      { className: 'cc-figures', 'aria-label': 'Key figures' },
      keyFigures(d).map((f) => h(Figure, { key: f.key, f, onProblems })),
    ),
    bankWaiting || unscheduled
      ? h(
          'div',
          { className: 'cc-alerts' },
          bankWaiting ? h(BankAlert, { bank: bankWaiting, onOpen: onBank }) : null,
          unscheduled ? h(UnscheduledAlert, { items: unscheduled, onOpenInvoice }) : null,
        )
      : null,
    h(
      'div',
      { className: `cc-columns${aside.length ? '' : ' cc-columns-single'}` },
      h(Decisions, { rows: d.decisions, user, onReview, onReviewAll }),
      aside.length ? h('aside', { className: 'cc-aside', 'aria-label': 'The agent and payments' }, aside) : null,
    ),
  );
}

/** "Problems caught, by value": its own screen, opened from the key figure. */
export function ProblemsPage({ data, onExit = () => {} }) {
  const d = data?.dashboard;
  if (!d) return h('p', { className: 'hint' }, 'Loading…');
  return h(
    'div',
    { className: 'cc cc-problems-page' },
    h(
      'div',
      { className: 'cc-page-head' },
      h('button', { type: 'button', className: 'cc-link', onClick: onExit }, '← Home'),
      h('h1', null, 'Problems caught before payment'),
      h('p', { className: 'cc-muted' }, `${money(d.problems.value)} across ${plural(d.problems.invoices, 'invoice')} held back by the checks.`),
    ),
    h(ProblemsByValue, { byType: d.problems.byType }),
  );
}

// The sidebar's icons (24px line icons; decorative: each item has its text label).
const ICONS = {
  home: 'M3 11l9-7 9 7M5 10v10h5v-6h4v6h5V10',
  invoice: 'M7 3h7l4 4v14H7zM14 3v4h4M10 12h5M10 16h5',
  payment: 'M3 7h18v12H3zM3 11h18M7 15h4',
  mail: 'M3 6h18v12H3zM3 7l9 6 9-6',
  bank: 'M4 10h16M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18M12 3l9 5H3z',
  report: 'M5 3h14v18H5zM9 17v-4M12 17V9M15 17v-6',
  supplier: 'M3 21V9l6-4v4l6-4v4l6-4v16zM7 17h2M11 17h2M15 17h2',
  settings:
    'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
};
export const Icon = ({ name, size = 20 }) =>
  h(
    'svg',
    {
      className: 'cc-icon',
      viewBox: '0 0 24 24',
      width: size,
      height: size,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.7,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    h('path', { d: ICONS[name] || ICONS.home }),
  );

/**
 * The sidebar's navigation (createElement, so the tests can render it): the section
 * "Finance agent" with this person's screens, each with its count badge. Collapsed:
 * icons only (the label stays for screen readers and as the tooltip).
 */
export function SimpleNav({ user, active = 'dashboard', onPick = () => {}, badges = {}, collapsed = false }) {
  const items = navItems(user);
  const home = items.filter((n) => n.key === 'dashboard');
  const agent = items.filter((n) => n.key !== 'dashboard');
  const item = (n) =>
    h(
      'li',
      { key: n.key },
      h(
        'button',
        {
          type: 'button',
          className: 'cc-nav-item',
          'aria-current': n.key === active ? 'page' : undefined,
          title: collapsed ? n.label : undefined,
          'data-nav': n.key,
          onClick: () => onPick(n),
        },
        h(Icon, { name: n.icon }),
        h('span', { className: collapsed ? 'cc-nav-label sr-only' : 'cc-nav-label' }, n.label),
        badges[n.key] ? h('span', { className: 'cc-nav-badge', 'aria-hidden': 'true' }, String(badges[n.key])) : null,
        badges[n.key] ? h('span', { className: 'sr-only' }, `, ${badges[n.key]} waiting`) : null,
      ),
    );
  return h(
    'nav',
    { className: 'cc-nav', 'aria-label': 'Main' },
    h('ul', { className: 'cc-nav-list' }, home.map(item)),
    agent.length
      ? h(
          React.Fragment,
          null,
          h('p', { className: collapsed ? 'cc-nav-section sr-only' : 'cc-nav-section', id: 'cc-nav-agent' }, 'Finance agent'),
          h('ul', { className: 'cc-nav-list', 'aria-labelledby': 'cc-nav-agent' }, agent.map(item)),
        )
      : null,
  );
}

// Which nav item a Simple-mode screen belongs to (for the header's highlight).
const SCREEN_NAV = {
  home: 'dashboard',
  invoices: 'invoices',
  review: 'invoices',
  invoice: 'invoices',
  add: 'invoices',
  emails: 'emails',
  email: 'emails',
  problems: 'dashboard',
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
