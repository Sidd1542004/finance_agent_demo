// A password an administrator sets is temporary: adding a user in Admin > Users, approving an
// access request, or resetting someone's password (the create-admin script is the only
// exception). At the next sign-in the person must choose their own before anything else works; unused, it stops working after 72 hours (an administrator can set a new one).
// Each step is audited.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp, PASSWORD, PEOPLE } from '../test-support/app.js';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

const t = await startApp();
test.after(t.stop);
const { AccessRequest, AuditEvent, User } = await import('../src/models/index.js');
const { TEMPORARY_PASSWORD_HOURS, TEMPORARY_EXPIRED } = await import('../src/services/users.js');
const { PASSWORD_CHANGE_REQUIRED } = await import('../src/auth/middleware.js');

const admin = await t.signIn('admin');
const TEMP = 'a temporary first password';
const OWN = 'my very own new password';

const signIn = async (email, password) => {
  const c = t.client();
  const res = await c.post('/api/auth/login', { email, password });
  return { c, res };
};
async function approved(name, email, roles = ['reviewer']) {
  assert.equal((await t.client().post('/api/auth/access-requests', { name, email })).status, 202);
  const r = await AccessRequest.findOne({ email }).lean();
  const res = await admin.post(`/api/admin/access-requests/${r._id}/approve`, { roles, password: TEMP });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data.user;
}
const blocked = (res) => res.status === 403 && res.data.code === 'password_change_required' && res.data.error === PASSWORD_CHANGE_REQUIRED;

test('an approved request: the first password is temporary, and nothing works until the person chooses their own', async () => {
  const user = await approved('Nina New', 'nina@work.example', ['reviewer', 'approver']);
  assert.equal(user.mustChangePassword, true);
  const stored = await User.findOne({ email: 'nina@work.example' }).lean();
  const hours = (stored.temporaryPasswordExpiresAt - Date.now()) / 3600000;
  assert.ok(hours > TEMPORARY_PASSWORD_HOURS - 0.1 && hours <= TEMPORARY_PASSWORD_HOURS, `expires in ${hours} h`);
  const set = await AuditEvent.findOne({ action: 'temporary_password_set', subjectId: user.id }).lean();
  assert.match(set.detail, /expires/);

  const { c, res } = await signIn('nina@work.example', TEMP);
  assert.equal(res.status, 200);
  assert.equal(res.data.user.mustChangePassword, true);
  assert.equal((await c.get('/api/auth/me')).data.user.mustChangePassword, true);
  // Every screen's data waits: lists, role-checked routes and the agent.
  for (const url of ['/api/my-tasks', '/api/invoices?filter=all', '/api/status']) assert.ok(blocked(await c.get(url)), url);
  assert.ok(blocked(await c.post('/api/orchestrator/ask', { question: 'Which invoices are overdue?' })));

  // Choosing: the temporary password is needed, and the new one must be different.
  assert.equal((await c.post('/api/auth/password', { currentPassword: 'not the temporary one', newPassword: OWN })).status, 400);
  assert.equal((await c.post('/api/auth/password', { currentPassword: TEMP, newPassword: TEMP })).status, 400);
  assert.equal((await c.post('/api/auth/password', { currentPassword: TEMP, newPassword: 'short' })).status, 400);
  const changed = await c.post('/api/auth/password', { currentPassword: TEMP, newPassword: OWN });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  assert.equal(changed.data.user.mustChangePassword, false);
  assert.equal((await c.get('/api/my-tasks')).status, 200, 'the same session works at once');
  assert.ok(await AuditEvent.exists({ action: 'temporary_password_replaced', subjectId: user.id }));
  const after = await User.findById(user.id).lean();
  assert.equal(after.temporaryPassword, false);
  assert.equal(after.temporaryPasswordExpiresAt, null);
  // The temporary password no longer signs in; their own does, with nothing to change.
  assert.equal((await signIn('nina@work.example', TEMP)).res.status, 401);
  const own = await signIn('nina@work.example', OWN);
  assert.equal(own.res.data.user.mustChangePassword, false);
});

test('unused for 72 hours, the temporary password stops working; the administrator sets a new one', async () => {
  const user = await approved('Lena Late', 'lena@work.example');
  await User.updateOne({ _id: user.id }, { $set: { temporaryPasswordExpiresAt: new Date(Date.now() - 60000) } });
  const late = await signIn('lena@work.example', TEMP);
  assert.equal(late.res.status, 401);
  assert.equal(late.res.data.error, TEMPORARY_EXPIRED);
  assert.ok(await AuditEvent.exists({ action: 'temporary_password_expired', subjectId: user.id }));
  // A wrong password still gets the usual answer: the expiry is only told to someone who knows the password.
  assert.equal((await signIn('lena@work.example', 'a wrong long password')).res.data.error, 'The email or password is incorrect.');
  // The list tells the administrator.
  const row = (await admin.get('/api/admin/users')).data.items.find((u) => u.email === 'lena@work.example');
  assert.equal(row.temporaryPasswordExpired, true);

  assert.equal((await admin.post(`/api/admin/users/${user.id}/password`, { password: 'a second temporary one' })).status, 200);
  const again = await signIn('lena@work.example', 'a second temporary one');
  assert.equal(again.res.status, 200);
  assert.equal(again.res.data.user.mustChangePassword, true);
  assert.equal((await again.c.post('/api/auth/password', { currentPassword: 'a second temporary one', newPassword: OWN })).status, 200);
});

test('a session started before the expiry cannot choose a password after it', async () => {
  const user = await approved('Sid Slow', 'sid@work.example');
  const { c } = await signIn('sid@work.example', TEMP);
  await User.updateOne({ _id: user.id }, { $set: { temporaryPasswordExpiresAt: new Date(Date.now() - 1000) } });
  const res = await c.post('/api/auth/password', { currentPassword: TEMP, newPassword: OWN });
  assert.equal(res.status, 401);
  assert.equal(res.data.error, TEMPORARY_EXPIRED);
});

test('an administrator resetting a password: the same rule, audited, and signed out everywhere', async () => {
  const rita = await t.signIn('reviewer');
  assert.equal((await rita.get('/api/my-tasks')).status, 200);
  const id = t.users.reviewer.id;
  assert.equal((await admin.post(`/api/admin/users/${id}/password`, { password: TEMP })).status, 200);
  const audit = await AuditEvent.findOne({ action: 'password_reset', subjectId: id }).sort({ _id: -1 }).lean();
  assert.match(audit.detail, /Temporary password/);
  assert.match(audit.detail, /expires/);
  assert.equal((await rita.get('/api/my-tasks')).status, 401, 'the old session ended');
  assert.equal((await signIn(PEOPLE.reviewer.email, PASSWORD)).res.status, 401, 'the old password is gone');
  const { c, res } = await signIn(PEOPLE.reviewer.email, TEMP);
  assert.equal(res.data.user.mustChangePassword, true);
  assert.ok(blocked(await c.get('/api/my-tasks')));
  assert.equal((await c.post('/api/auth/password', { currentPassword: TEMP, newPassword: PASSWORD + ' again' })).status, 200);
  assert.equal((await c.get('/api/my-tasks')).status, 200);
});

test('an administrator with a temporary password reaches no administrator route either', async () => {
  const id = t.users.approverPayer.id;
  await admin.patch(`/api/admin/users/${id}`, { roles: ['admin'] });
  await admin.post(`/api/admin/users/${id}/password`, { password: TEMP });
  const { c } = await signIn(PEOPLE.approverPayer.email, TEMP);
  for (const url of ['/api/admin/users', '/api/admin/access-requests']) assert.ok(blocked(await c.get(url)), url);
  assert.ok(blocked(await c.post('/api/admin/users', { email: 'z@test.example', name: 'Z', password: PASSWORD, roles: ['admin'] })));
  // Signing out still works.
  assert.equal((await c.post('/api/auth/logout', {})).status, 200);
});

test('a user the administrator adds in Admin > Users gets a temporary password too: audited, 72 hours, chosen at first sign-in', async () => {
  const res = await admin.post('/api/admin/users', { email: 'direct@test.example', name: 'Dee Direct', password: TEMP, roles: ['payer'] });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  assert.equal(res.data.mustChangePassword, true);
  const stored = await User.findOne({ email: 'direct@test.example' }).lean();
  const hours = (stored.temporaryPasswordExpiresAt - Date.now()) / 3600000;
  assert.ok(hours > TEMPORARY_PASSWORD_HOURS - 0.1 && hours <= TEMPORARY_PASSWORD_HOURS, `expires in ${hours} h`);
  const set = await AuditEvent.findOne({ action: 'temporary_password_set', subjectId: res.data.id }).lean();
  assert.ok(set, 'audited');
  assert.equal(set.actor, PEOPLE.admin.name);
  const listed = (await admin.get('/api/admin/users')).data.items.find((u) => u.email === 'direct@test.example');
  assert.equal(listed.temporaryPasswordExpired, false);
  assert.ok(listed.temporaryPasswordExpiresAt);

  const { c, res: login } = await signIn('direct@test.example', TEMP);
  assert.equal(login.data.user.mustChangePassword, true);
  assert.ok(blocked(await c.get('/api/payments')));
  const changed = await c.post('/api/auth/password', { currentPassword: TEMP, newPassword: OWN });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  assert.equal((await c.get('/api/payments')).status, 200);

  // Unused for 72 hours: refused, and the administrator sets a new one.
  await admin.post('/api/admin/users', { email: 'late@test.example', name: 'Lee Late', password: TEMP, roles: ['reviewer'] });
  await User.updateOne({ email: 'late@test.example' }, { temporaryPasswordExpiresAt: new Date(Date.now() - 1000) });
  const late = await signIn('late@test.example', TEMP);
  assert.equal(late.res.status, 401);
  assert.equal(late.res.data.error, TEMPORARY_EXPIRED);
});

test('the create-admin script is the only exception: its administrator keeps the password given', async () => {
  const env = { ...process.env, ADMIN_PASSWORD: OWN };
  const { stdout } = await run(process.execPath, [path.join(here, '../src/scripts/create-admin.js'), '--email', 'cli@test.example', '--name', 'Cleo Cli'], {
    env,
    cwd: path.join(here, '..'),
  });
  assert.match(stdout, /Administrator created: Cleo Cli/);
  const stored = await User.findOne({ email: 'cli@test.example' }).lean();
  assert.equal(Boolean(stored.temporaryPassword), false);
  const { c, res } = await signIn('cli@test.example', OWN);
  assert.equal(res.status, 200);
  assert.equal(res.data.user.mustChangePassword, false);
  assert.equal((await c.get('/api/admin/users')).status, 200);
});
