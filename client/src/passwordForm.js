// Choosing your own password after signing in with a temporary one (views/Login.jsx
// ChoosePassword). The same rules the server applies (server/src/auth/passwords.js and
// services/users.js changeOwnPassword), checked first so the person sees them at once; the
// server checks again.

export const PASSWORD_MIN = 12;

/** What is wrong with the new password, or null. */
export function newPasswordProblem({ current = '', next = '', confirm = '' } = {}) {
  if (!current) return 'Enter the temporary password you signed in with.';
  if (next.length < PASSWORD_MIN) return `Your new password needs at least ${PASSWORD_MIN} characters.`;
  if (next.length > 200) return 'Your new password is too long (at most 200 characters).';
  if (next === current) return 'Choose a new password, not the temporary one.';
  if (next !== confirm) return 'The two new passwords are not the same.';
  return null;
}

/** The Users table's note for an account with a temporary password (GET /api/admin/users), or null. */
export function temporaryNote(u, when = (d) => new Date(d).toLocaleString('en-AU')) {
  if (!u?.mustChangePassword) return null;
  if (u.temporaryPasswordExpired) return 'Temporary password expired: set a new one';
  return u.temporaryPasswordExpiresAt ? `Temporary password, until ${when(u.temporaryPasswordExpiresAt)}` : 'Temporary password';
}
