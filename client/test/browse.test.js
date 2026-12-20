// Simple mode covers every non-admin action (docs/simple-view-checklist.md), and
// Full view is for administrators only. What each page shows, per role; the
// server still decides every action.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterInvoices,
  pageActions,
  PAGE_ACTIONS,
  askPresets,
  noticeDrafts,
  statementRights,
  recentMonths,
  effectiveView,
  mayUseFullView,
  STATUS_FILTERS,
} from '../src/simple/browse.js';
import { parseRoute, routeSearch } from '../src/simple/route.js';
import { navItems, navKeyFor } from '../src/simple/dashboard.js';

const people = {
  reviewer: { id: 'u1', name: 'Rita Reviewer', roles: ['reviewer'] },
  approver: { id: 'u2', name: 'Priya Approver', roles: ['approver'] },
  payer: { id: 'u3', name: 'Sam Payer', roles: ['payer'] },
  admin: { id: 'u4', name: 'Ada Admin', roles: ['admin'] },
};
const ID = 'a'.repeat(24);

test('the invoices page: search by number or supplier (case and punctuation ignored), filter by status', () => {
  const items = [
    { _id: '1', status: 'needs_review', extracted: { invoiceNumber: 'SCP-7731', vendorName: 'Southern Cross Pallets Pty Ltd' } },
    { _id: '2', status: 'approved', extracted: { invoiceNumber: 'BG-2026-0914', vendorName: 'Bluegum IT Services' } },
    { _id: '3', status: 'payment_completed', extracted: { invoiceNumber: 'HOS-10517', vendorName: 'Harbour Office Supplies' } },
    { _id: '4', status: 'cancelled', extracted: { invoiceNumber: 'X-1', vendorName: null } },
  ];
  const ids = (opts) => filterInvoices(items, opts).map((x) => x._id);
  assert.deepEqual(ids({}), ['1', '2', '3', '4'], 'every invoice by default');
  assert.deepEqual(ids({ search: 'scp7731' }), ['1'], 'the number without the dash');
  assert.deepEqual(ids({ search: 'BLUEGUM' }), ['2'], 'the supplier, any case');
  assert.deepEqual(ids({ search: 'harbour office' }), ['3']);
  assert.deepEqual(ids({ status: 'approved' }), ['2']);
  assert.deepEqual(ids({ status: 'paid' }), ['3']);
  assert.deepEqual(ids({ status: 'cancelled', search: 'x-1' }), ['4']);
  assert.deepEqual(ids({ status: 'waiting', search: 'bluegum' }), [], 'both must match');
  assert.ok(STATUS_FILTERS.every(([v, label]) => v && label));
});

test('the invoice page offers exactly the actions the server allows this person now', () => {
  const detail = {
    actions: [
      { id: 'reverse_approval', enabled: true, permitted: true, noteRequired: true },
      { id: 'reopen', enabled: true, permitted: true, noteRequired: true },
      { id: 'cancel', enabled: true, permitted: false, noteRequired: true }, // another role's
      { id: 'payment_failed', enabled: false, permitted: true }, // not in this status
      { id: 'approve', enabled: true, permitted: true }, // a decision: the review wizard's
      { id: 'schedule_payment', enabled: true, permitted: true }, // the payment run's
      { id: 'rerun', enabled: true, permitted: true, noteRequired: false },
    ],
  };
  const got = pageActions(detail);
  assert.deepEqual(
    got.map((a) => a.id),
    ['reverse_approval', 'reopen', 'rerun'],
  );
  assert.equal(got[0].noteRequired, true);
  assert.equal(got[2].noteRequired, false);
  assert.ok(got.every((a) => a.label && a.help));
  // Every action the checklist names has a plain-words label.
  for (const id of ['reverse_approval', 'reopen', 'cancel', 'payment_failed', 'start_recovery', 'close_recovery', 'edit_fields', 'link_po', 'rerun'])
    assert.ok(PAGE_ACTIONS[id], id);
  assert.deepEqual(pageActions(null), []);
});

test('preset questions on an invoice page name the invoice and its supplier', () => {
  const q = askPresets({ extracted: { invoiceNumber: 'SCP-7731', vendorName: 'Southern Cross Pallets Pty Ltd' } });
  assert.ok(q.length >= 3);
  assert.ok(q.every((x) => x.includes('SCP-7731') || x.includes('Southern Cross Pallets')));
  assert.deepEqual(askPresets({ extracted: {} }), [], 'no number, no presets');
});

test('payment notices: payers draft them; reviewers and approvers do not (approvers send)', () => {
  const failed = { status: 'failed' };
  const processing = { status: 'processing' };
  assert.deepEqual(
    noticeDrafts(failed, [], people.payer).map((d) => d.kind),
    ['payment_failed'],
  );
  assert.deepEqual(
    noticeDrafts(processing, [], people.payer).map((d) => d.kind),
    ['payment_processing'],
  );
  assert.deepEqual(noticeDrafts(failed, [{ kind: 'payment_failed', status: 'draft' }], people.payer), [], 'one at a time');
  assert.equal(noticeDrafts(failed, [{ kind: 'payment_failed', status: 'discarded' }], people.payer).length, 1, 'again after a discard');
  assert.deepEqual(noticeDrafts(failed, [], people.reviewer), [], 'reviewers get no payment notices');
  assert.deepEqual(noticeDrafts(failed, [], people.approver), []);
  assert.deepEqual(noticeDrafts({ status: 'paid' }, [], people.payer), []);
});

test('bank statements: payers upload, process again and decide; approvers look', () => {
  assert.deepEqual(statementRights(people.payer), { canUpload: true, canRerun: true, canResolve: true, canLook: true });
  assert.deepEqual(statementRights(people.approver), { canUpload: false, canRerun: false, canResolve: false, canLook: true });
  assert.equal(statementRights(people.reviewer).canLook, false);
});

test('reports: this month and the eleven before it', () => {
  const m = recentMonths(new Date('2026-12-20T10:00:00Z'));
  assert.equal(m.length, 12);
  assert.equal(m[0].value, '2026-12');
  assert.equal(m[11].value, '2026-01');
  assert.match(m[0].label, /December 2026/);
});

test('the new screens in the address bar and the nav', () => {
  assert.deepEqual(parseRoute(`?view=simple&screen=invoice&id=${ID}`), { screen: 'invoice', id: ID, step: 1 });
  assert.equal(parseRoute('?view=simple&screen=invoice').screen, 'home', 'an invoice page needs its invoice');
  assert.equal(parseRoute('?view=simple&screen=payment-history').screen, 'payment-history');
  assert.equal(routeSearch({ screen: 'invoice', id: ID }), `?view=simple&screen=invoice&id=${ID}`);
  assert.equal(navKeyFor('invoice'), 'invoices');
  assert.equal(navKeyFor('payment-history'), 'payments');
  assert.ok(
    navItems(people.reviewer).some((n) => n.screen === 'suppliers'),
    'reviewers see suppliers (read only)',
  );
  assert.ok(!navItems(people.reviewer).some((n) => n.key === 'payments'), 'reviewers get no payments');
});

test('Full view is for administrators: everyone else always gets Simple', () => {
  for (const who of ['reviewer', 'approver', 'payer']) {
    const u = people[who];
    assert.equal(mayUseFullView(u), false, who);
    assert.equal(effectiveView(u, { asked: 'full' }), 'simple', `${who}: ?view=full is ignored`);
    assert.equal(effectiveView(u, { remembered: 'full' }), 'simple', `${who}: a saved Full preference is ignored`);
    assert.equal(effectiveView(u, {}), 'simple');
  }
  // An approver who is also a payer is still not an administrator.
  assert.equal(mayUseFullView({ roles: ['approver', 'payer'] }), false);
  const admin = people.admin;
  assert.equal(mayUseFullView(admin), true);
  assert.equal(effectiveView(admin, {}), 'simple', 'Simple first');
  assert.equal(effectiveView(admin, { remembered: 'full' }), 'full', 'their choice is remembered');
  assert.equal(effectiveView(admin, { asked: 'simple', remembered: 'full' }), 'simple', 'the address wins');
  assert.equal(effectiveView(null, {}), null, 'signed out');
});
