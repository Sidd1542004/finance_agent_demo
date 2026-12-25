// Simple mode's dashboard, "Command centre" (src/simple/dashboard.js), rendered
// to HTML in Node: the navigation by role, the four key figures, the decisions
// table (only what /api/my-tasks lists as this person's), the chips, and the
// cards on the right.

import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import ReactDOMServer from 'react-dom/server';
import { Dashboard, ProblemsPage, SimpleNav, navItems, navBadges, keyFigures, problemBars, roleLabel, initials, money } from '../src/simple/dashboard.js';

const render = (el, props) => ReactDOMServer.renderToStaticMarkup(React.createElement(el, props));
const people = {
  reviewer: { id: 'u1', name: 'Rita Reviewer', roles: ['reviewer'] },
  approver: { id: 'u2', name: 'Priya Approver', roles: ['approver'] },
  payer: { id: 'u3', name: 'Sam Payer', roles: ['payer'] },
  admin: { id: 'u4', name: 'Ada Admin', roles: ['admin'] },
};

const DASH = {
  overdue: { amount: 29236.46, count: 9, oldestDue: '2026-10-13' },
  waiting: { count: 3, ready: 1, needLook: 2 },
  problems: {
    invoices: 5,
    value: 7845.86,
    byType: [
      { id: 'price_match', label: 'Price above the purchase order', invoices: 1, value: 2890.36 },
      { id: 'po_found', label: 'No matching purchase order', invoices: 2, value: 1738 },
      { id: 'duplicate', label: 'Possible duplicate', invoices: 1, value: 1402.5 },
    ],
  },
  handled: { checked: 10, hoursSavedEstimate: 1, minutesPerInvoice: 6, from: '2026-09-07', to: '2026-10-07' },
  decisions: [
    {
      id: 'a'.repeat(24),
      invoiceNumber: 'BG-2026-0914',
      supplier: 'Bluegum IT Services Pty Ltd',
      amount: 18029,
      currency: 'AUD',
      found: { label: 'Ready to approve', tone: 'ready', more: 0 },
    },
    {
      id: 'b'.repeat(24),
      invoiceNumber: 'HOS-10517',
      supplier: 'Harbour Office Supplies Pty Ltd',
      amount: 2890.36,
      currency: 'AUD',
      found: { label: 'Price above the order', tone: 'check', more: 1 },
    },
    {
      id: 'c'.repeat(24),
      invoiceNumber: 'CPS-0388',
      supplier: 'Coastal Print & Sign',
      amount: 814,
      currency: 'AUD',
      found: { label: 'Unknown supplier, invalid ABN', tone: 'suspicious', more: 1 },
    },
  ],
  bank: { unmatched: 3, statements: 1 },
  payments7: {
    count: 1,
    total: 18029,
    items: [
      { id: 'd'.repeat(24), invoiceNumber: 'BG-2026-0914', supplier: 'Bluegum IT Services Pty Ltd', amount: 18029, currency: 'AUD', dueDate: '2026-12-21', status: 'approved' },
    ],
  },
};
const DATA = {
  tasks: { invoices: { count: 3, ids: DASH.decisions.map((d) => d.id) }, supplierEmails: { count: 2, ids: ['e'.repeat(24), 'f'.repeat(24)] } },
  briefing: { text: 'AUD 29,236.46 is overdue across 9 invoices.' },
  dashboard: DASH,
};
const NOW = new Date('2026-12-19T14:00:00');

test('the sidebar shows only what each role can use', () => {
  const keys = (who) => navItems(people[who]).map((n) => n.label);
  // The sidebar (app shell) names the screens in full and adds Supplier emails (it was reached
  // from Invoices) and, for administrators, Settings (Full view). The roles are the same as before.
  assert.deepEqual(keys('reviewer'), ['Home', 'Invoices', 'Supplier emails', 'Suppliers']);
  assert.deepEqual(keys('approver'), ['Home', 'Invoices', 'Payments', 'Supplier emails', 'Bank reconciliation', 'Month-end report', 'Suppliers']);
  assert.deepEqual(keys('payer'), ['Home', 'Invoices', 'Payments', 'Supplier emails', 'Bank reconciliation', 'Suppliers']);
  assert.deepEqual(
    keys('admin'),
    ['Home', 'Invoices', 'Payments', 'Supplier emails', 'Bank reconciliation', 'Month-end report', 'Suppliers', 'Settings'],
    'an administrator holds every role, and has Settings',
  );
  const html = render(SimpleNav, { user: people.payer, active: 'dashboard', badges: { invoices: 17 } });
  assert.match(html, /<nav class="cc-nav" aria-label="Main">/);
  assert.match(html, /aria-current="page" data-nav="dashboard">/);
  assert.match(html, /<p class="cc-nav-section" id="cc-nav-agent">Finance agent<\/p>/);
  assert.match(html, /<span class="cc-nav-badge" aria-hidden="true">17<\/span><span class="sr-only">, 17 waiting<\/span>/);
  assert.doesNotMatch(html, /Month-end report|Settings/, 'a payer has no reports and no settings');
  // Collapsed: icons only; each label stays for screen readers and as the tooltip.
  const small = render(SimpleNav, { user: people.payer, collapsed: true });
  assert.match(small, /title="Payments"/);
  assert.match(small, /<span class="cc-nav-label sr-only">Payments<\/span>/);
});

test('the sidebar badges come from /api/my-tasks counts', () => {
  assert.deepEqual(navBadges({ tasks: { invoices: { count: 17 }, supplierEmails: { count: 2 }, bankLines: { count: 0 }, payments: { count: 3 }, bankChanges: { count: 1 } } }), {
    invoices: 17,
    payments: 3,
    emails: 2,
    suppliers: 1,
  });
  assert.deepEqual(navBadges(null), {});
});

test('the header: the main role and initials', () => {
  assert.equal(roleLabel(people.approver), 'Approver');
  assert.equal(roleLabel({ roles: ['reviewer', 'payer'] }), 'Payer');
  assert.equal(roleLabel({ roles: [] }), 'No role yet');
  assert.equal(initials('Siddharth Varma'), 'SV');
  assert.equal(initials('Rita'), 'R');
});

test('the four key figures, with the hours saved labelled as an estimate', () => {
  const f = keyFigures(DASH);
  assert.deepEqual(
    f.map((x) => [x.key, x.value]),
    [
      ['overdue', 'AUD 29,236.46'],
      ['waiting', '3 invoices'],
      ['problems', 'AUD 7,845.86'],
      ['handled', 'About 1 hour saved'],
    ],
  );
  assert.match(f[0].note, /^9 invoices, oldest due 13 Oct$/);
  assert.equal(f[1].note, '1 ready to approve, 2 need a look');
  assert.equal(f[2].note, '5 invoices held back by the checks');
  assert.match(f[3].note, /10 invoices read and checked \(estimate: 6 minutes per invoice\)/);
  assert.deepEqual(
    f.map((x) => x.tone),
    ['bad', 'plain', 'warn', 'navy'],
  );
  const calm = keyFigures({ ...DASH, overdue: { amount: 0, count: 0, oldestDue: null }, waiting: { count: 0, ready: 0, needLook: 0 } });
  assert.equal(calm[0].value, 'Nothing overdue');
  assert.equal(calm[1].note, 'Nothing is waiting for you.');
});

test('the decisions table: exactly the rows /api/my-tasks gives, each with its chip and a Review button', () => {
  const reviewed = [];
  const html = render(Dashboard, { data: DATA, user: people.approver, now: NOW, onReview: (id) => reviewed.push(id) });
  const rows = html.match(/<tr data-invoice="[^"]+"/g) || [];
  assert.deepEqual(
    rows.map((r) => r.match(/"([^"]+)"$/)[1]),
    ['BG-2026-0914', 'HOS-10517', 'CPS-0388'],
  );
  assert.match(html, /<span class="cc-chip cc-chip-ready">Ready to approve<\/span>/);
  assert.match(html, /<span class="cc-chip cc-chip-check">Price above the order<span class="cc-chip-more"> \+1<\/span><\/span>/);
  assert.match(html, /<span class="cc-chip cc-chip-suspicious">Unknown supplier, invalid ABN/);
  assert.equal((html.match(/>Review<\/button>/g) || []).length, 3);
  assert.match(html, />Review all in order<\/button>/);
  assert.match(html, /AUD 18,029\.00/);
  // Nothing to decide: the all-clear line, no table.
  const none = render(Dashboard, { data: { ...DATA, dashboard: { ...DASH, decisions: [], waiting: { count: 0, ready: 0, needLook: 0 } } }, user: people.payer, now: NOW });
  assert.match(none, /All clear: nothing is waiting for your decision\./);
  assert.doesNotMatch(none, /<table/);
  assert.doesNotMatch(none, /Review all in order/);
});

test('the hero: greeting, date, the summary sentence and the quick actions by role', () => {
  const html = render(Dashboard, { data: DATA, user: people.reviewer, now: NOW });
  assert.match(html, /<section class="cc-hello" aria-label="Today">/);
  assert.match(html, /<h1>Good afternoon, Rita<\/h1>/);
  assert.match(html, /Saturday,? 19 December 2026/);
  assert.match(html, /<p class="cc-briefing">AUD 29,236.46 is overdue across 9 invoices.<\/p>/);
  assert.match(html, />Check the mailbox<\/button>/);
  assert.match(html, />Add an invoice<\/button>/);
  const payer = render(Dashboard, { data: DATA, user: people.payer, now: NOW });
  assert.doesNotMatch(payer, /Check the mailbox|Add an invoice/, 'a payer adds no invoices');
  assert.match(payer, />Start with the first invoice<\/button>/);
});

test('Home: one row of four figures, alert lines only when there is something to act on, and at most two cards beside the list', () => {
  const html = render(Dashboard, { data: DATA, user: people.approver, now: NOW, onProblems: () => {} });
  assert.equal((html.match(/data-figure="/g) || []).length, 4);
  // "Problems caught, by value" moved to its own screen, linked from its figure.
  assert.doesNotMatch(html, /Problems caught, by value/);
  assert.match(html, /data-figure="problems">[\s\S]*?>See them by value<\/button>/);
  // The bank statement: one alert line above the list, only when lines are waiting.
  assert.match(html, /<div class="cc-alert cc-bank-alert" role="note">/);
  assert.match(html, /3 statement lines don’t match a payment yet/);
  assert.match(html, />Match the lines<\/button>/);
  assert.ok(html.indexOf('cc-bank-alert') < html.indexOf('cc-decisions'), 'the alert is above the list');
  const matched = render(Dashboard, { data: { ...DATA, dashboard: { ...DASH, bank: { unmatched: 0, statements: 1 } } }, user: people.approver, now: NOW });
  assert.doesNotMatch(matched, /cc-bank-alert|Match the lines/);
  // The right column: Payments in the next 7 days (and, for administrators, Handled by the agent today).
  assert.match(html, /<aside class="cc-aside"/);
  assert.match(html, /Payments in the next 7 days/);
  assert.match(html, /1 approved invoice, AUD 18,029\.00 in all/);
  assert.equal((html.match(/class="cc-card cc-side/g) || []).length, 1);
  // "Also waiting for you" is in the hero now: one button per kind of task, with its count.
  const hero = html.slice(html.indexOf('cc-hello'), html.indexOf('cc-figures'));
  assert.match(hero, /<span id="cc-other-title" class="cc-also-title">Also waiting for you:<\/span>/);
  assert.match(hero, /class="cc-task simple-card-supplierEmails"[^>]*><span>Supplier emails<\/span><span class="cc-task-count">2<\/span>/);
  // A reviewer: no bank line, no payment card, so the list takes the whole width.
  const reviewer = render(Dashboard, { data: { ...DATA, dashboard: { ...DASH, bank: null, payments7: null } }, user: people.reviewer, now: NOW });
  assert.doesNotMatch(reviewer, /Bank statement|statement lines|Payments in the next 7 days|cc-aside/);
  assert.match(reviewer, /class="cc-columns cc-columns-single"/);
  assert.equal(money(1402.5), 'AUD 1,402.50');
});

test('the problems by value: their own screen, largest first', () => {
  const bars = problemBars(DASH.problems.byType);
  assert.deepEqual(
    bars.map((b) => [b.label, b.pct]),
    [
      ['Price above the purchase order', 100],
      ['No matching purchase order (2)', 60],
      ['Possible duplicate', 49],
    ],
  );
  const html = render(ProblemsPage, { data: DATA });
  assert.match(html, /<h1>Problems caught before payment<\/h1>/);
  assert.match(html, /AUD 7,845.86 across 5 invoices held back by the checks/);
  assert.match(html, /Problems caught, by value/);
  assert.ok(html.indexOf('Price above the purchase order') < html.indexOf('Possible duplicate'));
});
