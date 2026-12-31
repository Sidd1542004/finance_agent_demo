// What Simple mode shows of the agent's automations (server/src/services/automation.js):
// the approver's "Ready to approve" first, the administrator's "Handled by the agent today"
// and "Payments the agent couldn't schedule", "Done by the agent: ..." on an invoice, and the
// delivery slip form's helpers. Rendered to HTML in Node.

import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import ReactDOMServer from 'react-dom/server';
import { Dashboard, decisionGroups, agentTodayRows } from '../src/simple/dashboard.js';
import {
  AgentDone,
  agentDoneItems,
  scheduleProblemText,
  slipLines,
  canRecordSlip,
  slipBody,
  slipResultText,
  slipFileProblem,
  rereadText,
  rereadWatching,
} from '../src/simple/agentDone.js';
import { nextAskMs, madeProgress } from '../src/agentQueue.js';
import { documentButtons, recordedSlipText } from '../src/documentView.js';
import { paymentWarnings } from '../src/simple/flows.js';
import { formatValue, valueProblem, changedValues, toggleRole, isAmount, isRoles } from '../src/policyForm.js';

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
  // An alert line that opens to show which and why (Home keeps only what needs acting on).
  assert.match(html, /<details class="cc-alert cc-unscheduled">/);
  assert.match(html, /1 approved invoice need a person|1 approved invoice/);
  // Nothing the agent could not schedule: no line at all (it used to be an empty card saying "None").
  const empty = render(Dashboard, { data: dash({ agentToday: today, unscheduled: [] }), user: people.admin });
  assert.doesNotMatch(empty, /couldn’t schedule/);
  assert.match(empty, /Handled by the agent today/);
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

test('the delivery slip form: offered only to the roles the server allows (Settings) when goods wait for a slip; only lines with a quantity are sent', () => {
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
  // The server decides who may (slipRecorderRoles, administrators by default) and says so per person.
  for (const who of Object.values(people)) {
    assert.equal(canRecordSlip({ ...detail, mayRecordSlip: true }, who), true, who.name);
    assert.equal(canRecordSlip({ ...detail, mayRecordSlip: false }, who), false, who.name);
    assert.equal(canRecordSlip(detail, who), false, `${who.name}: not said, not shown`);
  }
  assert.equal(canRecordSlip({ ...detail, mayRecordSlip: true }, null), false);
  assert.equal(
    canRecordSlip({ ...detail, mayRecordSlip: true, invoice: { checks: [{ id: 'quantity_match', status: 'pass' }] } }, people.admin),
    false,
    'a slip is already recorded',
  );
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

test('the delivery slip file: PDF, JPG or PNG, at most 4 MB, and required', () => {
  assert.match(slipFileProblem(null), /Attach the delivery slip/);
  assert.equal(slipFileProblem({ name: 'slip.pdf', type: 'application/pdf', size: 1000 }), null);
  assert.equal(slipFileProblem({ name: 'photo.JPG', type: '', size: 1000 }), null, 'by its name when the browser gives no type');
  assert.equal(slipFileProblem({ name: 'scan.png', type: 'image/png', size: 1000 }), null);
  assert.match(slipFileProblem({ name: 'slip.docx', type: 'application/msword', size: 1000 }), /PDF, JPG or PNG/);
  assert.match(slipFileProblem({ name: 'slip.pdf', type: 'application/pdf', size: 5 * 1024 * 1024 }), /larger than 4 MB/);
});

test('a slip recorded in the app reads "Delivery slip recorded by <name>, <date>" with its file; an imported one does not', () => {
  const recorded = {
    kind: 'delivery_slip',
    label: 'Delivery slip',
    available: true,
    source: 'recorded',
    recordedBy: 'Ada Admin',
    recordedAt: '2026-12-25T03:00:00.000Z',
    filename: 'slip.pdf',
  };
  assert.equal(recordedSlipText(recorded), 'Delivery slip recorded by Ada Admin, 25 Dec 2026 (slip.pdf).');
  const [b] = documentButtons([recorded]);
  assert.deepEqual(
    { enabled: b.enabled, sentence: b.sentence, note: b.note },
    { enabled: true, sentence: true, note: 'Delivery slip recorded by Ada Admin, 25 Dec 2026 (slip.pdf).' },
  );
  const [g] = documentButtons([{ kind: 'delivery_slip', label: 'Delivery slip', available: true, source: 'generated' }]);
  assert.deepEqual({ note: g.note, sentence: g.sentence }, { note: null, sentence: false });
});

test('the payment run says why the agent left an invoice for the payer (above the automatic payment limit)', () => {
  const supplier = { name: 'Bluegum', state: 'verified', beneficiary: { verifiedAt: '2020-01-01' } };
  const w = paymentWarnings({ supplier, agentReason: 'Above the automatic payment limit (AUD 5,000.00).' });
  assert.deepEqual(w, [{ id: 'agent_left', text: 'Not scheduled by the agent: Above the automatic payment limit (AUD 5,000.00).', tone: 'check' }]);
  assert.deepEqual(paymentWarnings({ supplier }), []);
});

test('Settings: the payment limit is an AUD amount; the slip recorders are a choice of roles', () => {
  const limit = { key: 'autoScheduleMaxAmount', type: 'amount', unit: 'AUD', label: 'Largest payment', min: 0, max: 1000000, step: 0.01 };
  const roles = { key: 'slipRecorderRoles', type: 'roles', label: 'Who may record', options: ['reviewer', 'approver', 'payer', 'admin'] };
  assert.ok(isAmount(limit) && isRoles(roles));
  assert.equal(formatValue(limit, 5000), 'AUD 5,000');
  assert.match(valueProblem(limit, -1), /between AUD 0 and AUD 1,000,000/);
  assert.equal(valueProblem(limit, 5000), null);
  assert.equal(formatValue(roles, ['reviewer', 'admin']), 'reviewer, admin');
  assert.match(valueProblem(roles, []), /at least one role/);
  assert.deepEqual(toggleRole(roles, ['admin'], 'reviewer', true), ['reviewer', 'admin'], 'in the server’s order');
  assert.deepEqual(toggleRole(roles, ['reviewer', 'admin'], 'reviewer', false), ['admin']);
  // A role list is compared by its contents, not as the same array.
  assert.deepEqual(changedValues([{ ...roles, value: ['admin'] }], { slipRecorderRoles: ['admin'] }), {});
  assert.deepEqual(changedValues([{ ...roles, value: ['admin'] }], { slipRecorderRoles: ['reviewer', 'admin'] }), { slipRecorderRoles: ['reviewer', 'admin'] });
});

test('an open invoice keeps refreshing while it waits, and for a minute after, when the agent emails or rejects', () => {
  const now = Date.parse('2026-12-29T01:00:00Z');
  const watching = (status, secondsAgo) => rereadWatching({ reread: { status, endedAt: new Date(now - secondsAgo * 1000).toISOString() } }, now);
  for (const status of ['waiting', 'running']) assert.equal(rereadWatching({ reread: { status } }, now), true, status);
  assert.equal(watching('done', 5), true);
  assert.equal(watching('done', 61), false);
  assert.equal(watching('gave_up', 5), false);
  assert.equal(rereadWatching({ reread: null }, now), false);
});

test('an open page asks again only while something waits; an unfinished step is said on the invoice', () => {
  assert.equal(nextAskMs({ waiting: 0, nextInMs: null }), null);
  assert.equal(nextAskMs({ waiting: 2, nextInMs: 0 }), 4000);
  assert.equal(nextAskMs({ waiting: 2, nextInMs: 9000 }), 9000);
  assert.equal(nextAskMs({ waiting: 2, nextInMs: 90000 }), 15000);
  assert.equal(madeProgress({ did: { read: 0, waiting: 1 } }), false);
  assert.equal(madeProgress({ did: { acted: 1 } }), true);
  const step = (more) =>
    rereadText({ reread: { status: 'waiting', stage: 'act', nextAt: new Date(Date.now() + 60000).toISOString(), reason: 'The email could not be sent.', ...more } });
  assert.match(step({ code: 'act_failed' }), /has not finished its next step on this invoice \(The email could not be sent\)\. It tries again by itself/);
  assert.equal(step({ code: 'interrupted' }), null, 'nothing is said while the agent is at work');
});

test('waiting for a busy AI reader: said on the invoice, then what the agent did once it could', () => {
  const waiting = { status: 'needs_review', automation: null, reread: { status: 'waiting', attempts: 1, maxAttempts: 5, nextAt: '2026-12-29T01:00:00Z' } };
  assert.match(render(AgentDone, { invoice: waiting }), /Agent waiting to re-read with the AI \(busy\)\. Attempt 2 of 5 at about/);
  assert.match(rereadText({ reread: { status: 'running', attempts: 2, maxAttempts: 5 } }), /Trying now \(attempt 2 of 5\)/);
  for (const status of ['done', 'gave_up', 'cancelled']) assert.equal(rereadText({ reread: { status } }), null, status);
  assert.equal(rereadText({ reread: null }), null);
  const html = render(AgentDone, {
    invoice: { status: 'on_hold', reread: { status: 'done' }, automation: { done: [{ kind: 'reread', text: 'Read it again with the AI once it was free.' }] } },
  });
  assert.doesNotMatch(html, /waiting/);
  assert.match(html, /Done by the agent: Read it again with the AI once it was free\./);
});
