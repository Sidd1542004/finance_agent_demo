// Simple mode's "Add an invoice" wizard (src/simple/addInvoice.js): the agent's
// stages from the stored run steps, and the one-sentence result.

import test from 'node:test';
import assert from 'node:assert/strict';
import { stageRows, resultSentence, awaitsDecision, STAGES } from '../src/simple/addInvoice.js';
import { parseRoute } from '../src/simple/route.js';

const STEPS = [
  { stage: 'receive', status: 'done', ms: 4 },
  { stage: 'understand', status: 'done', ms: 30 },
  { stage: 'decide', status: 'done', ms: 12 },
  { stage: 'act', status: 'done', ms: 1 },
  { stage: 'verify', status: 'done', ms: 2 },
  { stage: 'escalate', status: 'done', ms: 1 },
];

test('the six stages in plain words, revealed one by one from the recorded run', () => {
  assert.deepEqual(STAGES, ['receive', 'understand', 'decide', 'act', 'verify', 'escalate']);
  assert.deepEqual(
    stageRows(STEPS, 2).map((r) => r.state),
    ['done', 'done', 'waiting', 'waiting', 'waiting', 'waiting'],
  );
  const all = stageRows(STEPS);
  assert.equal(all[2].label, 'Checked it against the purchase order, the delivery and the tax');
  assert.equal(all[3].label, 'Prepared it for a person (nothing is approved or paid)');
  assert.ok(all.every((r) => r.state === 'done'));
  assert.deepEqual(
    stageRows([
      { stage: 'receive', status: 'done' },
      { stage: 'understand', status: 'error' },
      { stage: 'decide', status: 'skipped' },
    ]).map((r) => r.state),
    ['done', 'error', 'skipped', 'waiting', 'waiting', 'waiting'],
  );
  assert.ok(
    stageRows([], 6).every((r) => r.state === 'waiting'),
    'nothing recorded yet',
  );
});

test('the result in one sentence: the invoice, where it stands, and how many problems', () => {
  const scp = {
    status: 'needs_review',
    extracted: { invoiceNumber: 'SCP-7731', vendorName: 'Southern Cross Pallets Pty Ltd' },
    checks: [
      { id: 'quantity_match', status: 'fail' },
      { id: 'reader_confidence', status: 'fail' },
      { id: 'tax_charged', status: 'pass' },
    ],
  };
  assert.equal(resultSentence(scp), 'Invoice SCP-7731 from Southern Cross Pallets Pty Ltd: The agent found something a person needs to look at. The agent found 2 problems.');
  assert.equal(
    resultSentence({ status: 'under_review', extracted: { invoiceNumber: 'HOS-10482' }, checks: [{ id: 'po_found', status: 'pass' }] }),
    'Invoice HOS-10482: Everything checks out. It is waiting for an approver. The agent found no problems.',
  );
  assert.equal(awaitsDecision(scp), true);
  assert.equal(awaitsDecision({ status: 'rejected' }), false);
});

test('the add wizard keeps its invoice in the address, so the result survives a reload', () => {
  assert.deepEqual(parseRoute(`?view=simple&screen=add&id=${'a'.repeat(24)}&step=3`), { screen: 'add', id: 'a'.repeat(24), step: 3 });
  assert.deepEqual(parseRoute('?view=simple&screen=add'), { screen: 'add', id: null, step: 1 });
});
