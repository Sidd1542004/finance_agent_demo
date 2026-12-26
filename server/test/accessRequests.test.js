// "Request access" on the sign-in page: a pending request with no account and no role,
// that only an administrator can approve (choosing roles) or decline; the person is
// emailed when approved (the simulated outbox here); every step is audited; the public
// form never says whether an email already has an account; the route is rate limited.

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { startApp, PASSWORD } from '../test-support/app.js';
import { serve, client } from '../test-support/mongo.js';

const t = await startApp();
test.after(t.stop);
const { AccessRequest, OutboxMessage, AuditEvent, User } = await import('../src/models/index.js');
const { REQUEST_RECEIVED } = await import('../src/services/accessRequests.js');
const { createAuthRouter } = await import('../src/routes/auth.js');

const admin = await t.signIn('admin');
const NEW_PASSWORD = 'a long first password';

const ask = (body) => t.client().post('/api/auth/access-requests', body);

test('a signed-out person can ask for access: a pending request, no account, no role, audited', async () => {
  const res = await ask({ name: 'Nina New', email: 'Nina@Work.example', note: 'I join accounts payable on Monday.' });
  assert.equal(res.status, 202, JSON.stringify(res.data));
  assert.deepEqual(res.data, { ok: true, message: REQUEST_RECEIVED });
  const r = await AccessRequest.findOne({ email: 'nina@work.example' }).lean();
  assert.equal(r.status, 'pending');
  assert.equal((r.roles || []).length, 0, 'no role');
  assert.equal(await User.exists({ email: 'nina@work.example' }), null, 'no account until an administrator approves');
  assert.ok(await AuditEvent.exists({ action: 'access_requested', subjectId: `access-request:${r._id}` }));
  // Signing in does nothing for them yet.
  assert.equal((await t.client().post('/api/auth/login', { email: 'nina@work.example', password: PASSWORD })).status, 401);
});

test('the sign-in page learns only whether this is a demo, for its "Sample data only" line', async () => {
  const me = await t.client().get('/api/auth/me');
  assert.equal(me.data.user, null);
  assert.equal(typeof me.data.demoMode, 'boolean');
});

test('the answer is the same for an existing account or a repeat, and nothing new is stored', async () => {
  const before = await AccessRequest.countDocuments();
  const existing = await ask({ name: 'Rita', email: 'rev@test.example' });
  const repeat = await ask({ name: 'Nina New', email: 'nina@work.example' });
  for (const res of [existing, repeat]) {
    assert.equal(res.status, 202);
    assert.deepEqual(res.data, { ok: true, message: REQUEST_RECEIVED });
  }
  assert.equal(await AccessRequest.countDocuments(), before);
  assert.equal(await AuditEvent.countDocuments({ action: 'access_request_repeated' }), 2);
});

test('the form checks the name and email; a note is optional', async () => {
  assert.equal((await ask({ name: 'N', email: 'n@work.example' })).status, 400);
  assert.equal((await ask({ name: 'No Email', email: 'not an email' })).status, 400);
  assert.equal((await ask({ name: 'Only Name', email: 'only@work.example' })).status, 202);
});

test('only administrators see and decide requests', async () => {
  const r = await AccessRequest.findOne({ email: 'nina@work.example' }).lean();
  for (const key of ['reviewer', 'approver', 'payer']) {
    const c = await t.signIn(key);
    assert.equal((await c.get('/api/admin/access-requests')).status, 403, key);
    assert.equal((await c.post(`/api/admin/access-requests/${r._id}/approve`, { roles: ['reviewer'], password: NEW_PASSWORD })).status, 403, key);
    assert.equal((await c.post(`/api/admin/access-requests/${r._id}/decline`, {})).status, 403, key);
  }
  assert.equal((await t.client().get('/api/admin/access-requests')).status, 401);
  const list = await admin.get('/api/admin/access-requests');
  assert.equal(list.status, 200);
  assert.ok(list.data.pending.some((p) => p.email === 'nina@work.example' && p.note.includes('Monday')));
  assert.ok(list.data.roles.includes('approver'));
});

test('approving needs a role and a valid password, then creates the account and emails the person (never the password)', async () => {
  const r = await AccessRequest.findOne({ email: 'nina@work.example' }).lean();
  const url = `/api/admin/access-requests/${r._id}/approve`;
  assert.equal((await admin.post(url, { roles: [], password: NEW_PASSWORD })).status, 400, 'a role is required');
  assert.equal((await admin.post(url, { roles: ['reviewer'], password: 'short' })).status, 400, 'the usual password rule');
  assert.equal((await admin.post(url, { roles: ['owner'], password: NEW_PASSWORD })).status, 400, 'only real roles');
  assert.equal(await User.exists({ email: 'nina@work.example' }), null, 'nothing made by the refused attempts');

  const ok = await admin.post(url, { roles: ['reviewer', 'approver'], password: NEW_PASSWORD });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.request.status, 'approved');
  assert.deepEqual(ok.data.user.roles, ['reviewer', 'approver']);
  assert.equal(ok.data.email.status, 'sent');

  const mail = await OutboxMessage.findOne({ kind: 'access_approved', to: 'nina@work.example' }).lean();
  assert.equal(mail.status, 'sent');
  assert.match(mail.body, /approved your request/);
  assert.match(mail.body, /reviewer, approver/);
  assert.ok(!mail.body.includes(NEW_PASSWORD), 'the password is never emailed');
  for (const action of ['access_approved', 'access_approved_emailed', 'user_created']) assert.ok(await AuditEvent.exists({ action }), action);

  // They can sign in now, with the roles the administrator chose.
  const nina = t.client();
  const login = await nina.post('/api/auth/login', { email: 'nina@work.example', password: NEW_PASSWORD });
  assert.equal(login.status, 200);
  assert.deepEqual(login.data.user.roles, ['reviewer', 'approver']);

  // A second decision on the same request is refused, and no second email goes out.
  assert.equal((await admin.post(url, { roles: ['payer'], password: NEW_PASSWORD })).status, 409);
  assert.equal((await admin.post(`/api/admin/access-requests/${r._id}/decline`, {})).status, 409);
  assert.equal(await OutboxMessage.countDocuments({ kind: 'access_approved' }), 1);
});

test('declining makes no account and sends no email; it is audited with the reason', async () => {
  await ask({ name: 'Dan Decline', email: 'dan@elsewhere.example' });
  const r = await AccessRequest.findOne({ email: 'dan@elsewhere.example' }).lean();
  const res = await admin.post(`/api/admin/access-requests/${r._id}/decline`, { reason: 'Not part of finance.' });
  assert.equal(res.status, 200);
  assert.equal(res.data.request.status, 'declined');
  assert.equal(await User.exists({ email: 'dan@elsewhere.example' }), null);
  assert.equal(await OutboxMessage.countDocuments({ to: 'dan@elsewhere.example' }), 0);
  const audit = await AuditEvent.findOne({ action: 'access_declined' }).lean();
  assert.match(audit.detail, /Not part of finance/);
  assert.ok((await admin.get('/api/admin/access-requests')).data.decided.some((d) => d.email === 'dan@elsewhere.example' && d.status === 'declined'));
  // A request that does not exist, or a malformed id.
  assert.equal((await admin.post('/api/admin/access-requests/nope/decline', {})).status, 404);
  assert.equal((await admin.post('/api/admin/access-requests/64b000000000000000000000/approve', { roles: ['payer'], password: NEW_PASSWORD })).status, 404);
});

test('requests are rate limited per address', async () => {
  // The suite turns the limit off (test-support/isolate.js); this router has it on, at 2 an hour.
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ auth: { accessRequestRateLimit: { max: 2 }, loginRateLimit: { max: 0 } } }));
  const s = await serve(app);
  try {
    const c = client(s.base);
    const send = (n) => c.post('/api/auth/access-requests', { name: `Rate ${n}`, email: `rate${n}@work.example` });
    assert.equal((await send(1)).status, 202);
    assert.equal((await send(2)).status, 202);
    const third = await send(3);
    assert.equal(third.status, 429);
    assert.match(third.data.error, /Too many access requests/);
    assert.equal(await AccessRequest.exists({ email: 'rate3@work.example' }), null, 'the limited request stored nothing');
  } finally {
    await s.close();
  }
});
