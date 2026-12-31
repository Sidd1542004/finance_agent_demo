// "Nothing was sent to a real supplier": the simulated outbox or the server's own test recipient, nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryProblem, setupProblem } from '../lib/delivery.js';

const SUPPLIER = 'accounts@supplier.example';
const TESTER = 'tester@example.com';
const SERVER = { mode: 'test_recipient', testRecipient: TESTER };
const problem = (delivery, server = SERVER) => deliveryProblem({ to: SUPPLIER, delivery }, server);

test('the simulated outbox passes, unless an address received it', () => {
  assert.equal(setupProblem({ mode: 'simulated_outbox', testRecipient: null }), null);
  assert.equal(problem({ mode: 'simulated_outbox', deliveredTo: null }), null);
  assert.match(problem({ mode: 'simulated_outbox', deliveredTo: SUPPLIER }), /delivered to an address/);
});

test('the test recipient passes only when it is the one the server reports', () => {
  assert.equal(setupProblem(SERVER), null);
  assert.equal(problem({ mode: 'test_recipient', deliveredTo: TESTER }), null);
  assert.equal(problem({ mode: 'test_recipient', deliveredTo: ' Tester@Example.com ' }), null);
  assert.match(problem({ mode: 'test_recipient', deliveredTo: 'someone@else.example' }), /not the test recipient/);
  assert.match(problem({ mode: 'test_recipient', deliveredTo: null }), /does not say who/);
  assert.match(problem({ mode: 'test_recipient', deliveredTo: TESTER }, { mode: 'simulated_outbox', testRecipient: null }), /not the test recipient/);
  assert.match(setupProblem({ mode: 'test_recipient', testRecipient: null }), /does not say who/);
});

test('a supplier’s address, live delivery or a missing record fails', () => {
  assert.match(problem({ mode: 'test_recipient', deliveredTo: SUPPLIER }, { mode: 'test_recipient', testRecipient: SUPPLIER }), /supplier’s address/);
  assert.match(problem({ mode: 'live', deliveredTo: SUPPLIER }), /supplier’s address/);
  assert.match(problem({ mode: 'live', deliveredTo: 'someone@else.example' }), /another address/);
  assert.match(problem(null), /does not say how/);
  assert.match(setupProblem({ mode: 'live' }), /"live"/);
  assert.match(setupProblem(undefined), /not reported/);
});

test('no address is written in a message', () => {
  for (const d of [
    { mode: 'live', deliveredTo: SUPPLIER },
    { mode: 'test_recipient', deliveredTo: 'someone@else.example' },
  ])
    assert.doesNotMatch(problem(d), /@/);
});
