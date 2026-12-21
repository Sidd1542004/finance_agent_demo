// A typed address cannot open a Simple-mode screen the person's role may not use:
// the dashboard opens instead (the roles are the nav's, in dashboard.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRoute, SCREENS } from '../src/simple/route.js';
import { mayOpenScreen, navItems } from '../src/simple/dashboard.js';

const as = (...roles) => ({ id: 'u1', name: 'Test', roles });
const reviewer = as('reviewer');
const approver = as('approver');
const payer = as('payer');
const admin = as('admin');
const noRole = as();
const ID = 'a'.repeat(24);
const ABN = '36600733916';
const address = (screen) => `?view=simple&screen=${screen}&id=${ID}&abn=${ABN}&step=2`;

test('?screen=reports: reviewers and payers get the dashboard; approvers and administrators get the reports page', () => {
  for (const user of [reviewer, payer, noRole]) assert.equal(parseRoute('?view=simple&screen=reports', user).screen, 'home', user.roles.join() || 'no role');
  for (const user of [approver, admin]) assert.equal(parseRoute('?view=simple&screen=reports', user).screen, 'reports', user.roles[0]);
});

test('every role-limited screen: the dashboard for a role the nav leaves out', () => {
  const expected = {
    reviewer: {
      payments: false,
      scheduled: false,
      'payment-history': false,
      reconcile: false,
      reports: false,
      invoices: true,
      review: true,
      add: true,
      emails: true,
      suppliers: true,
    },
    payer: { payments: true, scheduled: true, 'payment-history': true, reconcile: true, reports: false, invoices: true, suppliers: true },
    approver: { payments: true, scheduled: true, reconcile: true, reports: true, invoices: true, review: true },
    admin: Object.fromEntries(SCREENS.map((s) => [s, true])),
    noRole: { invoices: false, review: false, add: false, email: false, invoice: false, payments: false, reconcile: false, reports: false, suppliers: true, home: true },
  };
  const users = { reviewer, payer, approver, admin, noRole };
  for (const [key, screens] of Object.entries(expected)) {
    for (const [screen, allowed] of Object.entries(screens)) {
      const r = parseRoute(address(screen), users[key]);
      assert.equal(r.screen, allowed ? screen : 'home', `${key} ${screen}`);
      if (!allowed) assert.deepEqual(r, { screen: 'home', id: null, step: 1 }, `${key} ${screen}: the plain dashboard`);
    }
  }
});

test('the guard and the nav agree: a screen opens exactly when its nav item is offered', () => {
  for (const user of [reviewer, payer, approver, admin, noRole]) {
    const offered = new Set(navItems(user).map((n) => n.screen));
    for (const screen of ['invoices', 'scheduled', 'suppliers', 'reconcile', 'reports']) {
      assert.equal(mayOpenScreen(user, screen), offered.has(screen), `${user.roles.join() || 'no role'} ${screen}`);
    }
  }
});

test('without a person, parseRoute reads the address as before', () => {
  assert.equal(parseRoute('?view=simple&screen=reports').screen, 'reports');
});
