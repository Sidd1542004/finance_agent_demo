// Simple mode's home and wizard (src/simple/), rendered to HTML in Node, and
// the address-bar route and plain-language map they use.

import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import ReactDOMServer from 'react-dom/server';
import { Home, homeCards, greeting } from '../src/simple/home.js';
import { Wizard } from '../src/simple/wizard.js';
import { parseRoute, routeSearch, viewInAddress, rememberedView, rememberView } from '../src/simple/route.js';
import { checkSentence, isProblem, statusSentence, ACTION_PLAIN } from '../src/simple/plain.js';

const render = (el, props) => ReactDOMServer.renderToStaticMarkup(React.createElement(el, props));
const REVIEWER = { id: 'u1', name: 'Rita Reviewer', roles: ['reviewer'] };
const PAYER = { id: 'u2', name: 'Sam Payer', roles: ['payer'] };
const TASKS = {
  tasks: {
    invoices: { count: 3, ids: ['a'.repeat(24), 'b'.repeat(24), 'c'.repeat(24)] },
    supplierEmails: { count: 0, ids: [] },
    supplierQueries: { count: 1, ids: ['d'.repeat(24)], invoiceIds: ['e'.repeat(24)], drafts: 1 },
  },
  briefing: { text: 'AUD 29,236.46 is overdue across 9 invoices.' },
  month: {
    from: '2026-09-07',
    to: '2026-10-07',
    checked: 10,
    hoursSavedEstimate: 1,
    minutesPerInvoice: 6,
    problems: [{ id: 'quantity_match', label: 'Billed for more than was delivered', invoices: 1, value: 811.8 }],
  },
};

test('home: a greeting, the briefing, one card per task with its count and one sentence; empty kinds are left out', () => {
  const html = render(Home, { data: TASKS, user: REVIEWER });
  assert.match(html, /<h1>Good (morning|afternoon|evening), Rita<\/h1>/);
  assert.match(html, /AUD 29,236\.46 is overdue across 9 invoices\./);
  assert.match(html, /<div class="simple-card-count">3<\/div>.*<h3>Invoices to decide<\/h3><p>3 invoices are waiting for you\.<\/p>.*>Review now<\/button>/);
  assert.match(html, /1 query to a supplier is open \(1 draft not sent yet\)\./);
  assert.doesNotMatch(html, /Supplier emails/, 'no card for an empty kind');
  assert.match(html, />Add an invoice<\/button>/, 'a reviewer can add invoices');
  assert.match(html, /<strong>10<\/strong> invoices checked/);
  assert.match(html, /<strong>1<\/strong> billed for more than was delivered \(AUD 811\.80\)/);
  assert.match(html, /About 1 h<\/strong> saved \(estimate: 6 minutes per invoice\)/);
  assert.equal(greeting('Sam Payer', 9), 'Good morning, Sam');
  assert.equal(greeting('Sam Payer', 19), 'Good evening, Sam');
});

test('home: "All clear" when nothing needs the person; cards open the existing screens', () => {
  const html = render(Home, { data: { tasks: { payments: { count: 0, ids: [] } }, briefing: { text: 'Nothing is overdue.' }, month: { checked: 0 } }, user: PAYER });
  assert.match(html, /<h3>All clear<\/h3><p>Nothing needs you right now\.<\/p>/);
  assert.doesNotMatch(html, /Add an invoice/, 'a payer does not add invoices');
  const cards = homeCards({
    tasks: {
      payments: { count: 2, ids: [] },
      supplierEmails: { count: 1, ids: [] },
      bankChanges: { count: 1, ids: [] },
      bankLines: { count: 4, ids: [], statementIds: [] },
      supplierQueries: { count: 1, ids: [], invoiceIds: ['e'.repeat(24)], drafts: 0 },
    },
  });
  assert.deepEqual(
    cards.map((c) => [c.key, c.open]),
    [
      ['payments', { tab: 'payments' }],
      ['supplierQueries', { tab: 'invoices', invoiceId: 'e'.repeat(24) }],
      ['supplierEmails', { tab: 'queries' }],
      ['bankChanges', { tab: 'suppliers' }],
      ['bankLines', { tab: 'bank' }],
    ],
  );
  assert.equal(cards[0].sentence, '2 approved invoices are ready for the payment to be scheduled.');
});

test('wizard: the steps named with the current one marked, "Step 2 of 4", Back and Next', () => {
  const steps = [
    { key: 'a', title: 'What the agent found' },
    { key: 'b', title: 'Decide' },
    { key: 'c', title: 'Add a note' },
    { key: 'd', title: 'Done' },
  ];
  const html = render(Wizard, { title: 'Review SCP-7731', steps, step: 2, children: React.createElement('p', null, 'Body'), next: { label: 'Continue' }, onExit: () => {} });
  assert.match(html, /<button type="button" class="link wizard-exit">← Back to my tasks<\/button>/);
  assert.match(html, /<ol class="wizard-progress" aria-label="Step 2 of 4">/);
  assert.match(html, /<li class="wizard-step wizard-done">.*What the agent found.*<li class="wizard-step wizard-current" aria-current="step">.*Decide/);
  assert.match(html, /<aside class="wizard-rail"><h1 class="wizard-title">Review SCP-7731<\/h1><ol class="wizard-progress"/, 'the title and the steps in the panel on the left');
  assert.match(html, /<p class="wizard-where">Step 2 of 4<\/p><h2 class="wizard-step-heading">Decide<\/h2>/);
  const hinted = render(Wizard, { title: 'T', steps: steps.map((s) => ({ ...s, hint: `About ${s.title}` })), step: 2, children: null });
  assert.match(hinted, /<span class="wizard-step-title">What the agent found<\/span><span class="wizard-step-hint">About What the agent found<\/span>/, 'each step has its line');
  assert.match(hinted, /<h2 class="wizard-step-heading">Decide<\/h2><p class="wizard-step-sub">About Decide<\/p>/);
  assert.doesNotMatch(html, /wizard-step-hint|wizard-step-sub/, 'no empty lines when a step has none');
  assert.match(html, /<p>Body<\/p>/);
  assert.match(html, />Back<\/button><button type="button" class="btn btn-primary wizard-btn">Continue<\/button>/);
  const first = render(Wizard, { title: 'T', steps, step: 1, children: null });
  assert.doesNotMatch(first, />Back<\/button>/, 'no Back on the first step');
  assert.doesNotMatch(render(Wizard, { title: 'T', steps, step: 4, next: { hidden: true } }), /btn-primary/);
});

test('route: the screen, the invoice and the step live in the address; other parameters are kept', () => {
  assert.deepEqual(parseRoute(`?view=simple&screen=review&id=${'a'.repeat(24)}&step=3`), { screen: 'review', id: 'a'.repeat(24), step: 3 });
  assert.deepEqual(parseRoute('?view=simple&screen=review&step=2'), { screen: 'home', id: null, step: 1 }, 'a review without an invoice goes home');
  assert.deepEqual(parseRoute('?screen=nonsense'), { screen: 'home', id: null, step: 1 });
  assert.equal(routeSearch({ screen: 'add', step: 2 }, '?ingestion=connected'), '?ingestion=connected&view=simple&screen=add&step=2');
  assert.equal(routeSearch({ screen: 'home' }), '?view=simple');
  assert.equal(viewInAddress('?view=full'), 'full');
  assert.equal(viewInAddress('?x=1'), null);
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  assert.equal(rememberedView('u1', storage), null);
  rememberView('u1', 'full', storage);
  assert.equal(rememberedView('u1', storage), 'full');
  assert.equal(rememberedView('u2', storage), null, 'per person');
  const blocked = {
    getItem: () => {
      throw new Error('blocked');
    },
  };
  assert.equal(rememberedView('u1', blocked), null, 'blocked storage is fine');
});

test('plain words: one map from codes to sentences; problems are failures and blocking unconfirmed checks', () => {
  assert.equal(statusSentence('needs_review'), 'The agent found something a person needs to look at.');
  assert.equal(statusSentence('weird_new'), 'Status: weird new.');
  assert.equal(checkSentence({ id: 'quantity_match', status: 'fail' }), 'It bills for more than was ordered or delivered.');
  assert.equal(checkSentence({ id: 'quantity_match', status: 'unverified', blocking: true }), 'No delivery slip is recorded yet, so delivery is not confirmed.');
  assert.equal(checkSentence({ id: 'price_match', status: 'pass' }), 'The prices match the purchase order.');
  assert.equal(isProblem({ status: 'fail' }), true);
  assert.equal(isProblem({ status: 'unverified', blocking: true }), true);
  assert.equal(isProblem({ status: 'unverified' }), false);
  assert.equal(ACTION_PLAIN.approve_received.label, 'Approve what arrived');
});
