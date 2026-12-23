// Simple mode's "Check the mailbox now" (src/simple/mailbox.js): who may use it,
// which mailboxes it checks, and what it says for each outcome: imported, none,
// duplicate, failed (and rejected, and a mailbox that could not be checked).

import test from 'node:test';
import assert from 'node:assert/strict';
import { canCheckMailbox, mailboxesToCheck, mailboxOutcome, outcomeLines } from '../src/simple/mailbox.js';

const sync = (items, extra = {}) => ({ label: 'Gmail', data: { imported: 0, duplicates: 0, failed: 0, rejected: 0, error: null, items, ...extra } });
const SCP = {
  _id: 'inv1',
  status: 'needs_review',
  extracted: { invoiceNumber: 'SCP-7802', vendorName: 'Southern Cross Pallets Pty Ltd' },
  checks: [{ id: 'quantity_match', status: 'fail' }],
};

test('reviewers and administrators get the option (the server checks it again), on connected, paused or failing mailboxes', () => {
  for (const roles of [['reviewer'], ['admin'], ['reviewer', 'approver']]) assert.equal(canCheckMailbox({ roles }), true, roles.join());
  for (const roles of [['approver'], ['payer'], ['approver', 'payer'], []]) assert.equal(canCheckMailbox({ roles }), false, roles.join());
  const status = {
    providers: [
      { provider: 'gmail', label: 'Gmail', state: 'connected' },
      { provider: 'outlook', label: 'Outlook', state: 'not_configured' },
      { provider: 'x', label: 'X', state: 'disconnected' },
      { provider: 'y', label: 'Y', state: 'disabled' },
      { provider: 'z', label: 'Z', state: 'error' },
    ],
  };
  assert.deepEqual(
    mailboxesToCheck(status).map((p) => p.provider),
    ['gmail', 'y', 'z'],
  );
  assert.deepEqual(mailboxesToCheck(null), []);
});

test('imported: one line per invoice, with the agent’s one-sentence result and its id for Review now', () => {
  const outcome = mailboxOutcome([sync([{ id: 'i1', filename: 'SCP-7802.pdf', status: 'imported', invoiceId: 'inv1' }])]);
  const lines = outcomeLines(outcome, { inv1: SCP });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'imported');
  assert.equal(lines[0].invoiceId, 'inv1');
  assert.match(lines[0].text, /^SCP-7802\.pdf: Invoice SCP-7802 from Southern Cross Pallets Pty Ltd: .* The agent found 1 problem\.$/);
});

test('none: "No new invoices."', () => {
  assert.deepEqual(outcomeLines(mailboxOutcome([sync([])])), [{ kind: 'none', text: 'No new invoices.' }]);
  assert.deepEqual(outcomeLines(mailboxOutcome([])), [{ kind: 'none', text: 'No new invoices.' }]);
});

test('duplicate: no new invoice, said so', () => {
  const lines = outcomeLines(mailboxOutcome([sync([{ id: 'i2', filename: 'SCP-7802.pdf', status: 'duplicate', duplicateOf: 'inv1', invoiceId: null }])]));
  assert.deepEqual(lines, [{ kind: 'duplicate', text: 'SCP-7802.pdf: already here (the same file as an invoice we have). No new invoice was made.' }]);
});

test('failed and rejected attachments, and a mailbox that could not be checked, with their reasons', () => {
  const outcome = mailboxOutcome([
    sync([
      { id: 'i3', filename: 'scan.png', status: 'failed', reason: 'The invoice reader failed: Groq returned an error (503).' },
      { id: 'i4', filename: 'locked.pdf', status: 'rejected', reason: 'The PDF is password protected.' },
    ]),
    { label: 'Outlook', error: 'Connect the mailbox first.' },
    { label: 'Gmail (2)', data: { items: [], error: 'Gmail is rate limiting requests.' } },
  ]);
  assert.deepEqual(
    outcomeLines(outcome).map((l) => [l.kind, l.text]),
    [
      ['rejected', 'locked.pdf: not imported. The PDF is password protected.'],
      ['failed', 'scan.png: could not be imported this time. The invoice reader failed: Groq returned an error (503).'],
      ['error', 'Outlook: the mailbox could not be checked. Connect the mailbox first.'],
      ['error', 'Gmail (2): the mailbox could not be checked. Gmail is rate limiting requests.'],
    ],
  );
});

test('several mailboxes and outcomes together, imported first', () => {
  const outcome = mailboxOutcome([
    sync([
      { id: 'a', filename: 'a.pdf', status: 'duplicate' },
      { id: 'b', filename: 'b.pdf', status: 'imported', invoiceId: 'inv1' },
    ]),
    { label: 'Outlook', data: { items: [{ id: 'c', filename: 'c.pdf', status: 'imported', invoiceId: 'inv9' }] } },
  ]);
  assert.deepEqual(
    outcomeLines(outcome, { inv1: SCP }).map((l) => l.kind),
    ['imported', 'imported', 'duplicate'],
  );
  assert.equal(outcomeLines(outcome, {})[1].text, 'c.pdf: imported.', 'before its details are loaded');
});
