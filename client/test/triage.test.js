// Invoice triage on the client: the Unmatched filter (no supplier and no purchase
// order found), the plain sentences for the new findings, and the mailbox line
// for an attachment that is not an invoice.

import test from 'node:test';
import assert from 'node:assert/strict';
import { filterInvoices, STATUS_FILTERS } from '../src/simple/browse.js';
import { checkSentence } from '../src/simple/plain.js';
import { mailboxOutcome, outcomeLines } from '../src/simple/mailbox.js';

const unmatched = { id: 'unmatched', status: 'fail', severity: 'review' };

test('the Unmatched filter lists invoices waiting for a decision with neither a supplier nor a purchase order', () => {
  assert.ok(STATUS_FILTERS.some(([key]) => key === 'unmatched'));
  const items = [
    { _id: '1', status: 'needs_review', checks: [unmatched] },
    { _id: '2', status: 'needs_review', checks: [{ id: 'unmatched', status: 'pass' }] },
    { _id: '3', status: 'under_review', checks: [] },
    { _id: '4', status: 'rejected', checks: [unmatched] },
    { _id: '5', status: 'on_hold', checks: [unmatched] },
  ];
  assert.deepEqual(
    filterInvoices(items, { status: 'unmatched' }).map((x) => x._id),
    ['1', '5'],
  );
});

test('the new findings read as plain sentences', () => {
  assert.equal(checkSentence(unmatched), 'Unmatched: no supplier or purchase order found.');
  assert.match(checkSentence({ id: 'not_an_invoice', status: 'fail' }), /may not be an invoice/);
});

test('Check the mailbox now: an attachment that is not an invoice says so, with the reason, and that no invoice was made', () => {
  const outcome = mailboxOutcome([
    {
      label: 'Gmail',
      data: { items: [{ status: 'not_invoice', filename: 'statement.pdf', reason: 'No invoice number or total was found on it, so it does not look like an invoice.' }] },
    },
  ]);
  const lines = outcomeLines(outcome);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'not_invoice');
  assert.equal(lines[0].text, 'statement.pdf: not an invoice. No invoice number or total was found on it, so it does not look like an invoice. No invoice was made.');
});
