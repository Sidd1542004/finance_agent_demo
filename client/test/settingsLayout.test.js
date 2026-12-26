// Full view > Settings, laid out (src/policyForm.js): the cards and which settings each
// holds, the one-line help with the rest under "More", the summary at the top, and which
// cards are open, remembered in this browser. The settings, rules and saving are unchanged.

import test from 'node:test';
import assert from 'node:assert/strict';
import { settingsSections, splitHelp, policySummary, openSections, rememberOpenSection, SETTINGS_OPEN_KEY } from '../src/policyForm.js';

const FIELDS = [
  { key: 'matchThreshold', label: 'Match score for approval review', min: 0.5, max: 1, step: 0.01, format: 'fraction', value: 0.9 },
  { key: 'priceTolerancePct', label: 'Unit price may differ', min: 0, max: 0.2, step: 0.005, format: 'fraction', value: 0.02 },
  { key: 'confidenceFloor', label: 'Minimum invoice reading confidence', min: 0.5, max: 1, step: 0.01, format: 'fraction', value: 0.99 },
  { key: 'slipRecorderRoles', type: 'roles', label: 'Who may record a delivery slip in the app', options: ['reviewer', 'admin'], value: ['admin'] },
  { key: 'requireDeliverySlip', type: 'switch', label: 'Require delivery slip for goods', value: true },
  { key: 'autoSchedulePayments', type: 'switch', group: 'automation', label: 'Schedule payments after approval', value: true },
  { key: 'autoScheduleMaxAmount', type: 'amount', unit: 'AUD', group: 'automation', label: 'Largest payment', min: 0, max: 1000000, step: 0.01, value: 5000 },
  { key: 'autoRejectDuplicates', type: 'switch', group: 'automation', label: 'Reject duplicates', value: false },
  { key: 'autoSupplierQueries', type: 'switch', group: 'automation', label: 'Email the supplier about problems', value: true },
  { key: 'autoRecheck', type: 'switch', group: 'automation', label: 'Re-check', value: true },
  { key: 'autoRejectUnmatched', type: 'switch', group: 'automation', label: 'Reject unmatched', value: true },
];

test('settings are grouped into "Invoice checks" and "Agent automations", each in exactly one card', () => {
  const secs = settingsSections(FIELDS);
  assert.deepEqual(
    secs.map((s) => [s.title, s.fields.map((f) => f.key)]),
    [
      ['Invoice checks', ['matchThreshold', 'priceTolerancePct', 'confidenceFloor', 'requireDeliverySlip', 'slipRecorderRoles']],
      ['Agent automations', ['autoSchedulePayments', 'autoScheduleMaxAmount', 'autoRejectDuplicates', 'autoSupplierQueries', 'autoRecheck', 'autoRejectUnmatched']],
    ],
  );
  // A setting the server adds later still shows, under "Other settings"; nothing is lost or shown twice.
  const more = settingsSections([...FIELDS, { key: 'somethingNew', label: 'New', value: 1 }]);
  assert.deepEqual(more.at(-1), { id: 'other', title: 'Other settings', fields: [{ key: 'somethingNew', label: 'New', value: 1 }] });
  assert.equal(more.flatMap((s) => s.fields).length, FIELDS.length + 1);
});

test('help: one line (the first sentence), the rest under "More"', () => {
  assert.deepEqual(splitHelp('An invoice read with less confidence than this goes to Needs Review.'), {
    short: 'An invoice read with less confidence than this goes to Needs Review.',
    more: '',
  });
  assert.deepEqual(splitHelp('On: goods wait (goods receipt). Off: only marked. Service lines never need one.'), {
    short: 'On: goods wait (goods receipt).',
    more: 'Off: only marked. Service lines never need one.',
  });
  assert.deepEqual(splitHelp(''), { short: '', more: '' });
});

test('the summary: automations on and off, the payment limit, the match and confidence thresholds', () => {
  const s = policySummary(FIELDS);
  assert.deepEqual(s.on, ['Schedule payments after approval', 'Email the supplier about problems', 'Re-check', 'Reject unmatched']);
  assert.deepEqual(s.off, ['Reject duplicates']);
  assert.equal(s.paymentLimit, 'AUD 5,000');
  assert.equal(s.match, '90%');
  assert.equal(s.confidence, '99%');
});

test('which cards are open is remembered (all open at first; blocked storage is harmless)', () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  assert.deepEqual(openSections(storage), {});
  rememberOpenSection('automation', false, storage);
  assert.deepEqual(openSections(storage), { automation: false });
  assert.deepEqual(rememberOpenSection('checks', true, storage), { automation: false, checks: true });
  assert.equal(store.get(SETTINGS_OPEN_KEY), '{"automation":false,"checks":true}');
  store.set(SETTINGS_OPEN_KEY, 'not json');
  assert.deepEqual(openSections(storage), {});
  const blocked = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  };
  assert.deepEqual(openSections(blocked), {});
  assert.deepEqual(rememberOpenSection('checks', false, blocked), { checks: false });
});
