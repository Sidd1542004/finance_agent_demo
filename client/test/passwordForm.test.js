// Choosing your own password after a temporary one (src/passwordForm.js), and the
// administrator's note on an account that still has a temporary password.

import test from 'node:test';
import assert from 'node:assert/strict';
import { newPasswordProblem, temporaryNote } from '../src/passwordForm.js';

test('the new password: the temporary one is needed, 12+ characters, different, typed twice', () => {
  const ok = { current: 'a temporary first password', next: 'my very own new password', confirm: 'my very own new password' };
  assert.equal(newPasswordProblem(ok), null);
  assert.match(newPasswordProblem({ ...ok, current: '' }), /temporary password you signed in with/);
  assert.match(newPasswordProblem({ ...ok, next: 'short', confirm: 'short' }), /at least 12 characters/);
  assert.match(newPasswordProblem({ ...ok, next: ok.current, confirm: ok.current }), /not the temporary one/);
  assert.match(newPasswordProblem({ ...ok, confirm: 'something else entirely' }), /not the same/);
  assert.match(newPasswordProblem({ ...ok, next: 'x'.repeat(201), confirm: 'x'.repeat(201) }), /too long/);
});

test('the Users table says when a password is temporary, and when it has expired', () => {
  const when = () => '28 Dec, 9:00 pm';
  assert.equal(temporaryNote({ mustChangePassword: false }, when), null);
  assert.equal(temporaryNote({ mustChangePassword: true, temporaryPasswordExpiresAt: '2026-12-28T10:00:00Z' }, when), 'Temporary password, until 28 Dec, 9:00 pm');
  assert.equal(temporaryNote({ mustChangePassword: true, temporaryPasswordExpired: true }, when), 'Temporary password expired: set a new one');
});
