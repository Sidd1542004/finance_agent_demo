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

test('Import as invoice anyway: offered to reviewers and administrators on a Not an invoice line; the line then shows what became of it', async () => {
  const { canImportAnyway, withImportedAnyway } = await import('../src/simple/mailbox.js');
  for (const roles of [['reviewer'], ['admin']]) assert.equal(canImportAnyway({ roles }), true, roles.join());
  for (const roles of [['approver'], ['payer'], []]) assert.equal(canImportAnyway({ roles }), false, roles.join());

  const before = mailboxOutcome([{ label: 'Gmail', data: { items: [{ id: 'e1', status: 'not_invoice', filename: 'scan.pdf', reason: 'No invoice number was found on it.' }] } }]);
  const [line] = outcomeLines(before);
  assert.equal(line.kind, 'not_invoice');
  assert.equal(line.itemId, 'e1', 'the button knows which entry it is for');

  // Imported: the line becomes the invoice's result.
  const after = withImportedAnyway(before, { id: 'e1', filename: 'scan.pdf', status: 'imported', invoice: { id: 'inv9' } });
  assert.deepEqual(after.notInvoices, []);
  const invoices = { inv9: { _id: 'inv9', status: 'needs_review', extracted: { invoiceNumber: 'X-1', vendorName: 'Acme' }, checks: [{ id: 'unmatched', status: 'fail' }] } };
  const lines = outcomeLines(after, invoices);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'imported');
  assert.equal(lines[0].invoiceId, 'inv9');

  // Refused (the attachment is gone): it stays Not an invoice.
  const kept = withImportedAnyway(before, { id: 'e1', filename: 'scan.pdf', status: 'not_invoice', reason: 'No invoice number was found on it.' });
  assert.equal(outcomeLines(kept)[0].kind, 'not_invoice');
  // A duplicate: said as one.
  assert.equal(outcomeLines(withImportedAnyway(before, { id: 'e1', filename: 'scan.pdf', status: 'duplicate' }))[0].kind, 'duplicate');
});
