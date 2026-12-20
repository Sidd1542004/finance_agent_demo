// Simple mode, Stage 2: what the wizards show. Problems are listed on the first
// screen and can't be hidden; the extra actions come only from the server.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dueList,
  paymentWarnings,
  chequeWarning,
  cashShortfall,
  defaultPayDate,
  bankChangeRights,
  emailSentence,
  emailPath,
  openLines,
  lineNoteNeeded,
  moreActions,
  historyLine,
  remainingText,
} from '../src/simple/flows.js';

const DAY = 24 * 60 * 60 * 1000;

test('the payment run lists overdue invoices first, then by due date, with the total', () => {
  const { rows, total, overdue } = dueList(
    [
      { id: 'a', dueDate: '2026-12-30', amount: 100, currency: 'AUD' },
      { id: 'b', dueDate: '2026-12-01', amount: 50.5, currency: 'AUD' },
      { id: 'c', dueDate: '2026-12-22', amount: 10, currency: 'AUD' },
      { id: 'd', dueDate: '2026-11-15', amount: 1, currency: 'AUD' },
    ],
    '2026-12-20',
  );
  assert.deepEqual(
    rows.map((r) => r.id),
    ['d', 'b', 'c', 'a'],
  );
  assert.equal(overdue, 2);
  assert.equal(total, 161.5);
});

test('payment warnings: every problem that applies is listed, none can be hidden', () => {
  const now = Date.parse('2026-12-20T00:00:00Z');
  assert.deepEqual(
    paymentWarnings({ supplier: null, now }).map((w) => w.id),
    ['no_supplier'],
  );
  assert.deepEqual(
    paymentWarnings({ supplier: { name: 'Bluegum', state: 'unverified' }, openQuery: true, now }).map((w) => w.id),
    ['unverified', 'open_query'],
  );
  assert.deepEqual(
    paymentWarnings({ supplier: { name: 'Acme', state: 'change_pending' }, now }).map((w) => w.id),
    ['change_pending'],
  );
  const recent = { name: 'Acme', state: 'verified', beneficiary: { verifiedAt: new Date(now - 3 * DAY).toISOString() } };
  assert.deepEqual(
    paymentWarnings({ supplier: recent, openQuery: true, now }).map((w) => w.id),
    ['recently_changed', 'open_query'],
  );
  const old = { name: 'Acme', state: 'verified', beneficiary: { verifiedAt: new Date(now - 60 * DAY).toISOString() } };
  assert.deepEqual(paymentWarnings({ supplier: old, now }), [], 'a long-verified supplier with nothing open: no warnings');
});

test('cash shortfall and the default payment date', () => {
  assert.equal(cashShortfall(1500, { available: 1000 }), 500);
  assert.equal(cashShortfall(500, { available: 1000 }), null);
  assert.equal(cashShortfall(500, null), null, 'no account figures: no claim');
  assert.equal(defaultPayDate('2026-12-30', { date: '2026-12-21' }), '2026-12-30', 'the due date when it is still possible');
  assert.equal(defaultPayDate('2026-12-01', { date: '2026-12-21' }), '2026-12-21', 'overdue: the next possible date');
  assert.equal(defaultPayDate(null, { date: '2026-12-21' }), '2026-12-21');
});

test('bank-detail changes: the proposer cannot approve; reviewers only look', () => {
  const supplier = { canReveal: true, pending: { id: 'c1', proposedById: 'u-pay' } };
  const payer = { id: 'u-pay', roles: ['payer'] };
  const approver = { id: 'u-app', roles: ['approver'] };
  const reviewer = { id: 'u-rev', roles: ['reviewer'] };
  const both = { id: 'u-pay', roles: ['approver', 'payer'] };
  assert.equal(bankChangeRights(supplier, payer).canApprove, false);
  assert.equal(bankChangeRights(supplier, payer).canReject, true, 'the proposer may withdraw');
  assert.equal(bankChangeRights(supplier, approver).canApprove, true);
  assert.equal(bankChangeRights(supplier, both).canApprove, false, 'segregation of duties: not their own proposal');
  assert.equal(bankChangeRights(supplier, reviewer).canApprove, false);
  assert.equal(bankChangeRights(supplier, reviewer).canReject, false);
  assert.equal(bankChangeRights({ pending: null }, payer).canPropose, true);
  assert.equal(bankChangeRights({ pending: null }, reviewer).canPropose, false);
});

test('supplier emails: one sentence; bank-detail requests always go to the bank-detail check', () => {
  assert.equal(
    emailSentence({ supplier: { name: 'Harbour Office' }, understood: { intent: 'payment_status', invoiceNumbers: ['HOS-1', 'HOS-2'] } }),
    'Harbour Office (a known supplier) asks when invoices will be paid, about HOS-1, HOS-2.',
  );
  assert.equal(emailSentence({ from: 'x@evil.example', understood: {} }), 'x@evil.example (not a supplier we know) asks about something else.');
  assert.equal(emailPath({ understood: { intent: 'bank_details_change' }, draft: { body: 'Sure, done.' } }), 'bank', 'never answered, even with a draft');
  assert.equal(emailPath({ understood: { intent: 'payment_status' }, draft: { body: 'Paid on Friday.' } }), 'reply');
  assert.equal(emailPath({ understood: { intent: 'dispute' } }), 'person');
});

test('reconciliation: one open line at a time, and when a note is needed', () => {
  const lines = openLines([
    {
      _id: 's1',
      lines: [
        { n: 1, status: 'matched' },
        { n: 2, status: 'suggested' },
        { n: 3, status: 'unmatched' },
      ],
    },
    { _id: 's2', lines: [{ n: 1, status: 'exception' }] },
  ]);
  assert.deepEqual(
    lines.map((l) => `${l.statementId}:${l.n}`),
    ['s1:2', 's1:3', 's2:1'],
  );
  assert.equal(lineNoteNeeded({ kind: 'exact' }, 'confirm'), false);
  assert.equal(lineNoteNeeded({ kind: 'amount_differs' }, 'confirm'), true);
  assert.equal(lineNoteNeeded({ kind: 'exact' }, 'dismiss'), true);
  assert.equal(remainingText(2), '2 lines still waiting.');
  assert.equal(remainingText(0), 'No lines left: all done.');
});

test('More actions: only what the server allows this person now, with its note rule', () => {
  const detail = {
    actions: [
      { id: 'approve', enabled: true, permitted: true },
      { id: 'cancel', enabled: true, permitted: true, noteRequired: true },
      { id: 'rerun', enabled: true, permitted: false },
      { id: 'link_po', enabled: false, permitted: true },
      { id: 'edit_fields', enabled: true, permitted: true, noteRequired: true },
    ],
  };
  assert.deepEqual(
    moreActions(detail).map((a) => [a.id, a.noteRequired]),
    [
      ['edit_fields', true],
      ['cancel', true],
    ],
  );
  assert.deepEqual(moreActions({}), []);
});

test('history lines read as plain words', () => {
  const line = historyLine({ actor: 'Rita Reviewer', action: 'hold', from: 'needs_review', to: 'on_hold' }, { needs_review: 'Needs Review', on_hold: 'On Hold' });
  assert.equal(line, 'Rita Reviewer: hold (Needs Review → On Hold)');
  assert.equal(historyLine({ action: 'agent_completed' }), 'Someone: agent completed');
});

test('paying by cheque because bank details are not verified is a warning that stays', () => {
  const unverified = { supplier: 'Bluegum Packaging', warnings: paymentWarnings({ supplier: { name: 'Bluegum Packaging', state: 'unverified' } }) };
  const warning = chequeWarning(unverified, 'Cheque');
  assert.equal(warning.text, 'Bank details not verified for Bluegum Packaging: paying by cheque.');
  assert.equal(warning.id, 'cheque_unverified');
  // The same for a supplier not on file, or with a change waiting for approval.
  assert.ok(chequeWarning({ supplier: 'New Co', warnings: paymentWarnings({ supplier: null }) }, 'Cheque'));
  assert.ok(chequeWarning({ supplier: 'Pending', warnings: paymentWarnings({ supplier: { name: 'Pending', state: 'change_pending' } }) }, 'Cheque'));
  // It depends only on the method and the bank details, so it shows on every step the row is on.
  assert.deepEqual(chequeWarning(unverified, 'Cheque'), warning);
  // No warning for another method, or for a supplier with verified details.
  assert.equal(chequeWarning(unverified, 'Other'), null);
  const verified = { supplier: 'Harbour', warnings: paymentWarnings({ supplier: { name: 'Harbour', state: 'verified', beneficiary: {} } }) };
  assert.equal(chequeWarning(verified, 'Cheque'), null);
  assert.equal(chequeWarning(verified, 'EFT'), null);
});
