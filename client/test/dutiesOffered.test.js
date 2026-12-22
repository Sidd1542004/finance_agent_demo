// Segregation of duties in the payment run and Full view: the server's action
// list says whether this person may schedule an invoice (permitted) and why not
// (blockedBy, reason). The screens follow it: the approver of an invoice is not
// offered its payment when the rule is on; the payer is; with the rule off, both are.

import test from 'node:test';
import assert from 'node:assert/strict';
import { scheduleState } from '../src/simple/flows.js';
import { notPermittedText } from '../src/format.js';

const SAME = 'The person who approved an invoice cannot also schedule or record its payment.';
// schedule_payment as GET /api/invoices/:id returns it (lifecycle.js allowedActions).
const action = ({ permitted = true, duties = false } = {}) => ({
  id: 'schedule_payment',
  label: 'Schedule payment',
  role: 'payer',
  enabled: true,
  permitted: permitted && !duties,
  reason: duties ? SAME : null,
  ...(duties ? { blockedBy: 'segregation_of_duties' } : {}),
});

test('payment run, rule on: the approver may not schedule it and is told why; the payer may', () => {
  assert.deepEqual(scheduleState(action({ duties: true })), { allowed: false, reason: SAME }, 'the approver');
  assert.deepEqual(scheduleState(action()), { allowed: true, reason: null }, 'the payer');
});

test('payment run, rule off: both may schedule it', () => {
  // With the rule off the server does not set blockedBy for anyone.
  for (const who of ['approver', 'payer']) assert.deepEqual(scheduleState(action()), { allowed: true, reason: null }, who);
});

test('payment run: blocked by the invoice, missing, or not the role', () => {
  assert.deepEqual(scheduleState({ ...action(), enabled: false, reason: 'Not allowed while the invoice is Approved.' }), {
    allowed: false,
    reason: 'Not allowed while the invoice is Approved.',
  });
  assert.deepEqual(scheduleState(undefined), { allowed: false, reason: null });
  assert.equal(scheduleState(action({ permitted: false })).allowed, false, 'no payer role');
});

test('Full view: the hint says segregation of duties for the approver, the role otherwise', () => {
  assert.equal(notPermittedText(action({ duties: true })), SAME);
  assert.equal(notPermittedText(action({ permitted: false })), 'You need the Payer role to schedule payment.');
});
