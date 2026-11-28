// Simple mode's "Review an invoice" wizard (src/simple/review.js): problems
// always shown, only the server's allowed and permitted actions offered,
// "Ask the supplier" when a variance failed, the note, and a 409.

import test from 'node:test';
import assert from 'node:assert/strict';
import { splitChecks, decideOptions, suggestedNote, noteReady, quantityRows, isConflict, remainingAfter } from '../src/simple/review.js';

const REVIEWER = { roles: ['reviewer'] };
const APPROVER = { roles: ['approver'] };
const PAYER = { roles: ['payer'] };
const action = (id, over = {}) => ({ id, enabled: true, permitted: true, noteRequired: false, ...over });

const SCP = {
  invoice: {
    status: 'needs_review',
    checks: [
      { id: 'quantity_match', status: 'fail' },
      { id: 'reader_confidence', status: 'fail' },
      { id: 'tax_charged', status: 'pass' },
      { id: 'supplier_tax_id', status: 'unverified' },
      { id: 'po_found', status: 'pass' },
    ],
    lineMatches: [
      {
        onPo: true,
        sku: 'PAL-STD-1200',
        poDescription: 'Standard timber pallet 1200 x 1000',
        qtyOrdered: 12,
        qtyReceived: 10,
        qtyInvoiced: 12,
        pricePo: 38.5,
        priceInvoiced: 38.5,
        priceOk: true,
      },
      { onPo: true, sku: 'WRAP-500', poDescription: 'Stretch wrap 500mm roll', qtyOrdered: 30, qtyReceived: 30, qtyInvoiced: 30, pricePo: 9.2, priceInvoiced: 9.2, priceOk: true },
      { onPo: false, sku: 'X-1', description: 'Not on the PO' },
    ],
  },
  actions: [
    action('approve', { enabled: false, permitted: true }),
    action('approve_received'),
    action('reject', { noteRequired: true }),
    action('hold', { permitted: false, noteRequired: true }),
    action('reverse_approval'),
  ],
};

test('step 1: problems are always shown (failures and blocking unconfirmed checks); only passed checks fold away', () => {
  const { problems, passed, other } = splitChecks([...SCP.invoice.checks, { id: 'quantity_match', status: 'unverified', blocking: true }]);
  assert.deepEqual(
    problems.map((c) => c.id),
    ['quantity_match', 'reader_confidence', 'quantity_match'],
  );
  assert.deepEqual(
    passed.map((c) => c.id),
    ['tax_charged', 'po_found'],
  );
  assert.deepEqual(
    other.map((c) => c.id),
    ['supplier_tax_id'],
    'an unverified, non-blocking check is neither',
  );
});

test('step 1: Ordered / Delivered / Billed for the lines on the purchase order, with the differences marked', () => {
  const rows = quantityRows(SCP.invoice);
  assert.equal(rows.length, 2, 'only lines on the PO');
  assert.deepEqual(rows[0], {
    item: 'Standard timber pallet 1200 x 1000 (PAL-STD-1200)',
    ordered: 12,
    delivered: 10,
    billed: 12,
    differs: true,
    poPrice: 38.5,
    billedPrice: 38.5,
    priceDiffers: false,
  });
  assert.equal(rows[1].differs, false);
  assert.equal(quantityRows({ lineMatches: [{ onPo: true, qtyOrdered: 10, qtyReceived: null, qtyInvoiced: 10 }] })[0].delivered, 'no slip');
});

test('step 2: only actions the server allows and this person may take, in plain words; "Ask the supplier" for a variance', () => {
  const approver = decideOptions(SCP, APPROVER);
  assert.deepEqual(
    approver.map((o) => [o.id, o.label]),
    [
      ['approve_received', 'Approve what arrived'],
      ['reject', 'Reject'],
      ['ask_supplier', 'Ask the supplier'],
    ],
    'approve is disabled, hold is not permitted, reverse_approval is not offered in Simple mode',
  );
  assert.equal(approver[1].noteRequired, true);
  assert.equal(approver[2].kind, 'ask');
  assert.ok(!decideOptions(SCP, PAYER).some((o) => o.id === 'ask_supplier'), 'a payer cannot draft a query');
  const clean = { invoice: { checks: [{ id: 'quantity_match', status: 'pass' }] }, actions: [action('approve', { noteRequired: false })] };
  assert.deepEqual(
    decideOptions(clean, REVIEWER).map((o) => o.id),
    ['approve'],
    'no variance: no query',
  );
  assert.deepEqual(decideOptions({ invoice: { checks: [] }, actions: [] }, APPROVER), []);
});

test('step 3: a suggested note to start from; a required note must say something', () => {
  assert.equal(suggestedNote('approve'), 'Checked against the purchase order and the delivery.');
  assert.equal(suggestedNote('reject'), 'Rejected: ');
  assert.equal(suggestedNote('unknown'), '');
  const reject = { noteRequired: true };
  assert.equal(noteReady(reject, 'Rejected: '), false, 'the bare prompt is not a reason');
  assert.equal(noteReady(reject, 'On hold: waiting for'), false);
  assert.equal(noteReady(reject, 'Rejected: GST is wrong.'), true);
  assert.equal(noteReady({ noteRequired: false }, ''), true);
});

test('a 409 means the invoice changed; the next invoice skips the current one', () => {
  assert.equal(isConflict(Object.assign(new Error('changed'), { status: 409 })), true);
  assert.equal(isConflict(Object.assign(new Error('nope'), { status: 403 })), false);
  assert.deepEqual(remainingAfter(['a', 'b', 'c'], 'b'), ['a', 'c']);
  assert.deepEqual(remainingAfter(undefined, 'b'), []);
});

test('step 1 sentence: plain words from the state, no check codes, readable dates', async () => {
  const { stateSentence } = await import('../src/simple/review.js');
  const s = stateSentence({
    statusLabel: 'Needs Review',
    blockers: ["5 failed checks need a person's decision: reader_confidence, supplier_tax_id, supplier_known, po_found, match_score."],
    overdueCause: 'It still needs a decision (Needs Review); the due date 2026-10-13 has passed.',
  });
  assert.equal(s, 'It is in Needs Review. It still needs a decision (Needs Review); the due date 13 Oct 2026 has passed.');
  assert.doesNotMatch(s, /_/);
  assert.equal(
    stateSentence({ statusLabel: 'Payment Pending', blockers: ['No payer has recorded the cheque payment yet.'], overdueCause: null }),
    'It is in Payment Pending. No payer has recorded the cheque payment yet.',
  );
  assert.equal(stateSentence(null), '');
});

test('an invoice the agent never read (Received, no run): "Let the agent read it", for a reviewer only', async () => {
  const { notReadYet } = await import('../src/simple/review.js');
  const stuckInvoice = { invoice: { status: 'received', checks: [] }, run: null, actions: [action('rerun')] };
  assert.equal(notReadYet(stuckInvoice), true);
  assert.equal(notReadYet({ ...stuckInvoice, run: { _id: 'r1' } }), false, 'the agent has started');
  assert.equal(notReadYet({ invoice: { status: 'needs_review' }, run: null }), false);
  const [option] = decideOptions(stuckInvoice, REVIEWER);
  assert.deepEqual([option.id, option.label], ['rerun', 'Let the agent read it']);
  assert.match(option.help, /never started/);
  assert.deepEqual(decideOptions({ ...stuckInvoice, actions: [action('rerun', { permitted: false })] }, APPROVER), [], 'not offered to an approver');
  // On an invoice the agent has read, the same action keeps its usual words.
  assert.equal(decideOptions({ invoice: { status: 'needs_review', checks: [] }, run: {}, actions: [action('rerun')] }, REVIEWER)[0].label, 'Check it again');
});

test('skip: the next invoice in the person’s order, wrapping to the first; none when it is the only one', async () => {
  const { nextInQueue } = await import('../src/simple/review.js');
  assert.equal(nextInQueue(['a', 'b', 'c'], 'a'), 'b');
  assert.equal(nextInQueue(['a', 'b', 'c'], 'c'), 'a');
  assert.equal(nextInQueue(['a', 'b'], 'x'), 'a', 'not in the list (just decided): the first');
  assert.equal(nextInQueue(['a'], 'a'), null);
  assert.equal(nextInQueue([], 'a'), null);
});
