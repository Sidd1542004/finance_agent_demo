// What Simple mode shows of the agent's automations (server/src/services/automation.js):
// the approver's "Ready to approve" first, the administrator's "Handled by the agent today"
// and "Payments the agent couldn't schedule", "Done by the agent: ..." on an invoice, and the
// delivery slip form's helpers. Rendered to HTML in Node.

import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import ReactDOMServer from 'react-dom/server';
import { Dashboard, decisionGroups, agentTodayRows } from '../src/simple/dashboard.js';
import { AgentDone, agentDoneItems, scheduleProblemText, slipLines, canRecordSlip, slipBody, slipResultText } from '../src/simple/agentDone.js';

const render = (el, props) => ReactDOMServer.renderToStaticMarkup(React.createElement(el, props));
const people = {
  reviewer: { id: 'u1', name: 'Rita Reviewer', roles: ['reviewer'] },
  approver: { id: 'u2', name: 'Priya Approver', roles: ['approver'] },
  payer: { id: 'u3', name: 'Sam Payer', roles: ['payer'] },
  admin: { id: 'u4', name: 'Ada Admin', roles: ['admin'] },
};
const row = (n, tone, label) => ({ id: n.padEnd(24, '0').slice(0, 24), invoiceNumber: n, supplier: 'S', amount: 10, currency: 'AUD', found: { label, tone, more: 0 } });
const ROWS = [
  row('HOS-10560', 'check', 'No delivery slip yet'),
  row('BG-2026-0914', 'ready', 'Ready to approve'),
  row('BG-2026-0951', 'check', 'No purchase order'),
  row('BG-2026-0977', 'ready', 'Ready to approve'),
];
const dash = (over = {}) => ({
  tasks: {},
  dashboard: {
    overdue: { amount: 0, count: 0, oldestDue: null },
    waiting: { count: ROWS.length, ready: 2, needLook: 2 },
    problems: { invoices: 0, value: 0, byType: [] },
    handled: { checked: 10, hoursSavedEstimate: 1, minutesPerInvoice: 6 },
    decisions: ROWS,
    bank: null,
    payments7: null,
    agentToday: null,
    unscheduled: null,
    ...over,
  },
});

test('approvers: "Ready to approve" is the main list, the rest follows under "Needs a look first"', () => {
  const groups = decisionGroups(ROWS, people.approver);
  assert.deepEqual(
    groups.map((g) => [g.title, g.rows.map((r) => r.invoiceNumber)]),
    [
      ['Ready to approve (2)', ['BG-2026-0914', 'BG-2026-0977']],
      ['Needs a look first (2)', ['HOS-10560', 'BG-2026-0951']],
    ],
  );
  const html = render(Dashboard, { data: dash(), user: people.approver });
  assert.match(html, /<h2 id="cc-decisions-title">Ready to approve \(2\)<\/h2>/);
  assert.match(html, /Needs a look first \(2\)/);
  assert.ok(html.indexOf('BG-2026-0914') < html.indexOf('HOS-10560'), 'ready ones first');
  // Nothing ready: the heading stays, with a sentence, and the rest below.
  const none = render(Dashboard, { data: dash({ decisions: ROWS.filter((r) => r.found.tone !== 'ready') }), user: people.approver });
  assert.match(none, /Nothing is ready to approve right now/);
});

test('reviewers and payers keep one list: "Decisions waiting for you"', () => {
  for (const user of [people.reviewer, people.payer]) {
    assert.deepEqual(
      decisionGroups(ROWS, user).map((g) => g.title),
      ['Decisions waiting for you'],
    );
    assert.match(render(Dashboard, { data: dash(), user }), /Decisions waiting for you/);
  }
});

test('administrators: "Handled by the agent today" and "Payments the agent couldn’t schedule"; nobody else sees them', () => {
  const today = { date: '2026-12-25', scheduled: 3, duplicates: 1, emailed: 2, released: 1, unmatched: 4 };
  assert.deepEqual(
    agentTodayRows(today).map((r) => [r.label, r.value]),
    [
      ['Payments scheduled', 3],
      ['Rejected as duplicates', 1],
      ['Suppliers emailed', 2],
      ['Ready to approve after a re-check', 1],
      ['Rejected: no supplier or purchase order', 4],
    ],
  );
  const unscheduled = [
    {
      id: 'f'.repeat(24),
      invoiceNumber: 'BG-2026-0914',
      supplier: 'Bluegum IT Services Pty Ltd',
      amount: 18029,
      currency: 'AUD',
      code: 'bank_details',
      reason: 'No verified bank details.',
    },
  ];
  const html = render(Dashboard, { data: dash({ agentToday: today, unscheduled }), user: people.admin });
  assert.match(html, /Handled by the agent today/);
  assert.match(html, /data-count="unmatched"><span>Rejected: no supplier or purchase order<\/span><strong class="cc-list-right">4<\/strong>/);
  assert.match(html, /Payments the agent couldn’t schedule/);
  assert.match(html, /BG-2026-0914/);
  assert.match(html, /No verified bank details\./);
  const empty = render(Dashboard, { data: dash({ agentToday: today, unscheduled: [] }), user: people.admin });
  assert.match(empty, /None: every approved payment the agent tried was scheduled/);
  // The server sends null for everyone else, so the cards are not drawn.
  for (const user of [people.reviewer, people.approver, people.payer]) {
    const other = render(Dashboard, { data: dash(), user });
    assert.doesNotMatch(other, /Handled by the agent today|couldn’t schedule/);
  }
});

test('"Done by the agent: …" on an invoice, with the original of a duplicate to open', () => {
  const invoice = {
    status: 'rejected',
    automation: {
      done: [
        {
          kind: 'duplicate_rejected',
          label: 'Rejected as a duplicate',
          text: 'Rejected as a duplicate of invoice HOS-10482 (identical document).',
          at: '2026-12-25T01:00:00.000Z',
          link: { invoiceId: 'a'.repeat(24), invoiceNumber: 'HOS-10482' },
        },
        {
          kind: 'supplier_emailed',
          label: 'Supplier emailed',
          text: 'Emailed accounts@harbouroffice.example about a price above the purchase order.',
          at: '2026-12-25T01:01:00.000Z',
        },
      ],
    },
  };
  const items = agentDoneItems(invoice);
  assert.deepEqual(
    items.map((i) => i.text),
    [
      'Done by the agent: Rejected as a duplicate of invoice HOS-10482 (identical document).',
      'Done by the agent: Emailed accounts@harbouroffice.example about a price above the purchase order.',
    ],
  );
  const html = render(AgentDone, { invoice });
  assert.match(html, /<h3 class="agent-done-title">Done by the agent<\/h3>/);
  assert.match(html, /href="\?view=simple&amp;screen=invoice&amp;id=a{24}"/);
  assert.match(html, /Open the original \(HOS-10482\)/);
  // Nothing done by the agent: nothing drawn.
  assert.equal(render(AgentDone, { invoice: { status: 'under_review', automation: null } }), '');
});

test('why the agent could not schedule the payment shows while the invoice is still approved', () => {
  const p = { code: 'cash', reason: 'Not enough cash.' };
  assert.equal(scheduleProblemText({ status: 'approved', automation: { scheduleProblem: p } }), 'The agent could not schedule the payment: Not enough cash.');
  assert.equal(scheduleProblemText({ status: 'payment_pending', automation: { scheduleProblem: p } }), null, 'a payer scheduled it since');
  assert.equal(scheduleProblemText({ status: 'approved', automation: null }), null);
});

test('the delivery slip form: offered to reviewers when goods wait for a slip; only lines with a quantity are sent', () => {
  const detail = {
    invoice: { checks: [{ id: 'quantity_match', status: 'unverified', blocking: true }] },
    po: {
      poNumber: 'PO-2046',
      lines: [
        { sku: 'WBD-1200-900', description: 'Whiteboard 1200x900', qty: 10 },
        { sku: 'INSTALL', description: 'Installation', qty: 1, kind: 'service' },
      ],
    },
  };
  assert.deepEqual(slipLines(detail), [{ sku: 'WBD-1200-900', description: 'Whiteboard 1200x900', ordered: 10 }]);
  assert.equal(canRecordSlip(detail, people.reviewer), true);
  assert.equal(canRecordSlip(detail, people.admin), true);
  assert.equal(canRecordSlip(detail, people.approver), false);
  assert.equal(canRecordSlip(detail, people.payer), false);
  assert.equal(canRecordSlip({ ...detail, invoice: { checks: [{ id: 'quantity_match', status: 'pass' }] } }, people.reviewer), false, 'a slip is already recorded');
  assert.deepEqual(slipBody('PO-2046', '2026-12-24', { 'WBD-1200-900': '10', OTHER: '', ZERO: '0' }), {
    poNumber: 'PO-2046',
    receivedOn: '2026-12-24',
    lines: [{ sku: 'WBD-1200-900', qty: 10 }],
  });
  assert.equal(
    slipResultText({
      rechecked: [
        { invoiceNumber: 'HOS-10560', ready: true },
        { invoiceNumber: 'HOS-9', ready: false },
      ],
    }),
    'Delivery slip recorded, and the agent checked the waiting invoices again. Ready to approve now: HOS-10560. Still needs a person: HOS-9.',
  );
  assert.match(slipResultText({ rechecked: [] }), /process the invoice again/);
});
