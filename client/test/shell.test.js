// Simple mode's frame (src/simple/shell.js): "Search screens and actions" offers only
// what the person's role may open (the sidebar's and the ?screen= guard's rule), the
// matches for what is typed, and the / key focuses it except while typing in a field.

import test from 'node:test';
import assert from 'node:assert/strict';
import { searchEntries, matchEntries, slashFocuses } from '../src/simple/shell.js';
import { mayOpenScreen } from '../src/simple/dashboard.js';

const people = {
  reviewer: { roles: ['reviewer'] },
  approver: { roles: ['approver'] },
  payer: { roles: ['payer'] },
  admin: { roles: ['admin'] },
  noRole: { roles: [] },
};
const labels = (user, opts) => searchEntries(user, opts).map((e) => e.label);

test('search offers each role only the screens and actions it may use', () => {
  assert.deepEqual(labels(people.reviewer), [
    'Home',
    'Invoices',
    'Supplier emails',
    'Suppliers',
    'Add an invoice',
    'Check the mailbox',
    'Problems caught, by value',
    'Ask the agent',
  ]);
  assert.deepEqual(labels(people.payer), [
    'Home',
    'Invoices',
    'Payments',
    'Supplier emails',
    'Bank reconciliation',
    'Suppliers',
    'Schedule payments (payment run)',
    'Payment history',
    'Match bank statement lines',
    'Problems caught, by value',
    'Ask the agent',
  ]);
  const approver = labels(people.approver);
  assert.ok(approver.includes('Generate the month-end report'));
  assert.ok(!approver.includes('Add an invoice') && !approver.includes('Schedule payments (payment run)'), 'approvers add no invoices and run no payments');
  // Administrators: everything, plus Full view's Settings, Users and the switch.
  const admin = labels(people.admin, { fullAllowed: true });
  for (const l of ['Settings', 'Switch to Full view', 'Users and access requests', 'Add an invoice', 'Generate the month-end report']) assert.ok(admin.includes(l), l);
  // Without Full view (not an administrator, or the flag is off), no Full view entries at all.
  for (const who of ['reviewer', 'approver', 'payer']) assert.ok(!searchEntries(people[who]).some((e) => e.target.full || e.target.view), who);
  assert.ok(!labels(people.admin).includes('Settings'), 'Settings needs Full view');
  // A person with no role: Home, Suppliers, the problems and Ask; nothing to act on.
  assert.deepEqual(labels(people.noRole), ['Home', 'Suppliers', 'Problems caught, by value', 'Ask the agent']);
});

test('every screen search offers is one the guard lets the person open', () => {
  for (const [who, user] of Object.entries(people)) {
    for (const e of searchEntries(user, { fullAllowed: who === 'admin' })) if (e.target.screen) assert.ok(mayOpenScreen(user, e.target.screen), `${who}: ${e.label}`);
  }
});

test('matching: every word typed, in label, kind or keywords; everything when empty', () => {
  const all = searchEntries(people.payer);
  assert.equal(matchEntries(all, '').length, all.length);
  assert.deepEqual(
    matchEntries(all, 'bank').map((e) => e.label),
    ['Bank reconciliation', 'Match bank statement lines'],
  );
  assert.deepEqual(
    matchEntries(all, 'PAY hist').map((e) => e.label),
    ['Payment history'],
  );
  assert.deepEqual(
    matchEntries(all, 'reconcil').map((e) => e.label),
    ['Bank reconciliation', 'Match bank statement lines'],
  );
  assert.deepEqual(matchEntries(all, 'nothing like this'), []);
  assert.deepEqual(
    matchEntries(searchEntries(people.reviewer), 'gmail').map((e) => e.target),
    [{ screen: 'add', source: 'mailbox' }],
  );
});

test('the / key focuses the search, except while typing in a field or with a modifier', () => {
  const key = (target, extra = {}) => ({ key: '/', target, ...extra });
  assert.equal(slashFocuses(key({ tagName: 'BODY' })), true);
  assert.equal(slashFocuses(key({ tagName: 'BUTTON' })), true);
  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) assert.equal(slashFocuses(key({ tagName })), false, tagName);
  assert.equal(slashFocuses(key({ tagName: 'DIV', isContentEditable: true })), false);
  assert.equal(slashFocuses(key({ tagName: 'BODY' }, { ctrlKey: true })), false);
  assert.equal(slashFocuses({ key: 'a', target: { tagName: 'BODY' } }), false);
});
