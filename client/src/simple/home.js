// Simple mode's home, "What needs you today": a greeting, the briefing line,
// one card per kind of task with its count and one sentence, "All clear" when
// there is nothing, and what the agent handled. From GET /api/my-tasks only
// (server/src/services/myTasks.js). createElement, so the tests can render it.

import React from 'react';
import { hasRole, day } from '../format.js';

const h = React.createElement;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const money = (n) => `AUD ${Number(n || 0).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * The cards, most urgent kind first: [{ key, count, title, sentence, action, open }].
 * open: 'review' (Simple mode's review wizard) or { tab, invoiceId? } (the existing screen in Full view).
 */
export function homeCards(data) {
  const t = data?.tasks || {};
  const cards = [];
  const add = (key, title, sentence, action, open) => t[key]?.count > 0 && cards.push({ key, count: t[key].count, title, sentence, action, open });
  add('invoices', 'Invoices to decide', `${plural(t.invoices?.count, 'invoice is', 'invoices are')} waiting for you.`, 'Review now', 'review');
  add('payments', 'Payments to schedule', `${plural(t.payments?.count, 'approved invoice is', 'approved invoices are')} ready for the payment to be scheduled.`, 'Open payments', {
    tab: 'payments',
  });
  add(
    'supplierQueries',
    'Queries to suppliers',
    `${plural(t.supplierQueries?.count, 'query to a supplier is', 'queries to suppliers are')} open${t.supplierQueries?.drafts ? ` (${plural(t.supplierQueries.drafts, 'draft')} not sent yet)` : ''}.`,
    'Open the invoice',
    { tab: 'invoices', invoiceId: t.supplierQueries?.invoiceIds?.[0] || null },
  );
  add('supplierEmails', 'Supplier emails', `${plural(t.supplierEmails?.count, 'supplier email needs', 'supplier emails need')} a person.`, 'Open supplier emails', {
    tab: 'queries',
  });
  add(
    'bankChanges',
    'Bank-detail changes',
    `${plural(t.bankChanges?.count, 'change to a supplier’s bank details is', 'changes to suppliers’ bank details are')} waiting for approval.`,
    'Open suppliers',
    { tab: 'suppliers' },
  );
  add('bankLines', 'Bank statement lines', `${plural(t.bankLines?.count, 'bank statement line needs', 'bank statement lines need')} a decision.`, 'Open bank reconciliation', {
    tab: 'bank',
  });
  return cards;
}

export function greeting(name, hour = new Date().getHours()) {
  const first = String(name || '').split(' ')[0] || 'there';
  return `${hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'}, ${first}`;
}

function Handled({ month }) {
  if (!month?.checked) return null;
  const period = month.from ? `${day(month.from)} to ${day(month.to)}` : 'this month';
  return h(
    'section',
    { className: 'simple-handled', 'aria-label': 'Handled by the agent' },
    h('h2', null, 'Handled by the agent this month'),
    h('p', { className: 'hint' }, `The 30 days to the latest invoice (${period}).`),
    h(
      'ul',
      { className: 'simple-handled-list' },
      h('li', null, h('strong', null, month.checked), ` ${month.checked === 1 ? 'invoice' : 'invoices'} checked`),
      month.problems.slice(0, 4).map((p) => h('li', { key: p.id }, h('strong', null, p.invoices), ` ${p.label.toLowerCase()} (${money(p.value)})`)),
      h('li', null, h('strong', null, `About ${month.hoursSavedEstimate} h`), ` saved (estimate: ${month.minutesPerInvoice} minutes per invoice)`),
    ),
  );
}

/** onOpen(card), onAdd(). */
export function Home({ data, user, onOpen = () => {}, onAdd = () => {} }) {
  const cards = homeCards(data);
  const canAdd = hasRole(user, 'reviewer');
  return h(
    'div',
    { className: 'simple-home' },
    h('h1', null, greeting(user?.name)),
    data?.briefing ? h('p', { className: 'simple-briefing' }, data.briefing.text) : null,
    h('h2', { className: 'simple-section' }, 'What needs you today'),
    cards.length
      ? h(
          'div',
          { className: 'simple-cards' },
          cards.map((c) =>
            h(
              'article',
              { key: c.key, className: `simple-card simple-card-${c.key}` },
              h('div', { className: 'simple-card-count' }, c.count),
              h('div', { className: 'simple-card-text' }, h('h3', null, c.title), h('p', null, c.sentence)),
              h('button', { type: 'button', className: 'btn btn-primary simple-card-btn', onClick: () => onOpen(c) }, c.action),
            ),
          ),
        )
      : h('div', { className: 'simple-clear', role: 'status' }, h('h3', null, 'All clear'), h('p', null, 'Nothing needs you right now.')),
    canAdd ? h('div', { className: 'simple-add' }, h('button', { type: 'button', className: 'btn btn-outline simple-card-btn', onClick: () => onAdd() }, 'Add an invoice')) : null,
    h(Handled, { month: data?.month }),
  );
}
