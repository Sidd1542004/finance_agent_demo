import { useState } from 'react';
import { api } from '../api.js';
import { newPasswordProblem, PASSWORD_MIN } from '../passwordForm.js';
import markLight from '../assets/profitis-mark-light.png';

// The sign-in page, split screen: the brand panel (navy, on the left; a short header on
// phones) and the form. Sign in with email and password; "Request access" asks an
// administrator for an account (no account and no role until they approve it). While no
// account exists and the server has ADMIN_SETUP_TOKEN set, the first administrator can be
// created here.

const FEATURES = [
  ['doc', 'Reads every invoice and matches it to the purchase order and the delivery.'],
  ['bank', 'Reconciles bank statements and writes the month-end report.'],
  ['pay', 'Schedules approved payments within your limits.'],
];

function FeatureIcon({ kind }) {
  const paths = {
    doc: 'M7 3h7l4 4v14H7zM14 3v4h4M10 12h5M10 16h5',
    bank: 'M4 10h16M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18M12 3l9 5H3z',
    pay: 'M3 7h18v12H3zM3 11h18M7 15h4',
  };
  return (
    <span className="signin-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d={paths[kind]} />
      </svg>
    </span>
  );
}

/** The brand panel, shared by the sign-in page and "Choose your password". */
function BrandPanel({ demoMode }) {
  return (
    <section className="signin-brand" aria-label="Profitis Finance Operations Agent">
      <div className="signin-logo">
        <img src={markLight} alt="" width="36" height="36" />
        <span>Profitis</span>
      </div>
      <div className="signin-pitch">
        <p className="signin-kicker">Finance Operations Agent</p>
        <p className="signin-headline">The agent does the checking. People approve every invoice.</p>
        <ul className="signin-features">
          {FEATURES.map(([kind, text]) => (
            <li key={kind}>
              <FeatureIcon kind={kind} />
              <span>{text}</span>
            </li>
          ))}
        </ul>
      </div>
      {demoMode && <p className="signin-foot">Sample data only. Payments go to a simulated bank: no real money moves.</p>}
    </section>
  );
}

/**
 * Signed in with a temporary password (an administrator approved an access request or reset
 * the password): the person chooses their own before seeing anything else. POST /api/auth/password.
 */
export function ChoosePassword({ user, onDone, onSignOut }) {
  const [form, setForm] = useState({ current: '', next: '', confirm: '' });
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const submit = async (e) => {
    e.preventDefault();
    const problem = newPasswordProblem(form);
    if (problem) return setError(problem);
    setError(null);
    setBusy(true);
    try {
      const res = await api.changePassword(form.current, form.next);
      onDone(res.user || {});
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="signin">
      <BrandPanel />
      <main className="signin-panel">
        <form className="signin-form" onSubmit={submit} aria-labelledby="choose-title" noValidate>
          <img className="signin-mark" src={markLight} alt="" width="56" height="56" />
          <h1 id="choose-title">Choose your password</h1>
          <p className="signin-sub">
            Welcome, {String(user?.name || '').split(' ')[0] || 'there'}. You signed in with a temporary password from your administrator. Choose your own to continue: at least{' '}
            {PASSWORD_MIN} characters.
          </p>
          <label className="signin-label" htmlFor="cp-current">
            Temporary password
          </label>
          <input className="signin-input" id="cp-current" type="password" value={form.current} onChange={set('current')} autoComplete="current-password" required />
          <label className="signin-label" htmlFor="cp-next">
            New password
          </label>
          <input className="signin-input" id="cp-next" type="password" value={form.next} onChange={set('next')} autoComplete="new-password" required minLength={PASSWORD_MIN} />
          <label className="signin-label" htmlFor="cp-confirm">
            New password again
          </label>
          <input className="signin-input" id="cp-confirm" type="password" value={form.confirm} onChange={set('confirm')} autoComplete="new-password" required />
          {error && (
            <p className="signin-error" role="alert">
              {error}
            </p>
          )}
          <button className="signin-btn signin-btn-primary" type="submit" disabled={busy}>
            {busy ? 'Working…' : 'Save and continue'}
          </button>
          <button type="button" className="signin-btn signin-btn-secondary" onClick={onSignOut} disabled={busy}>
            Sign out
          </button>
        </form>
      </main>
    </div>
  );
}

export default function Login({ setupRequired, setupEnabled, demoMode = false, onSignedIn }) {
  const [mode, setMode] = useState(setupRequired && setupEnabled ? 'setup' : 'login'); // login | setup | request
  const [form, setForm] = useState({ email: '', password: '', name: '', token: '', note: '' });
  const [error, setError] = useState(null);
  const [sent, setSent] = useState(null); // the server's answer to a request
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const switchTo = (next) => {
    setError(null);
    setSent(null);
    setMode(next);
  };

  const submit = async (e) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (mode === 'request') {
        const res = await api.requestAccess({ name: form.name, email: form.email, note: form.note });
        setSent(res.message);
        return;
      }
      const res = mode === 'setup' ? await api.setup(form) : await api.login(form.email, form.password);
      onSignedIn(res.user);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const title = mode === 'setup' ? 'Create the first administrator' : mode === 'request' ? 'Request access' : 'Sign in';
  const subtitle =
    mode === 'request'
      ? 'Tell an administrator who you are. You get an account, and a role, only once they approve it.'
      : mode === 'setup'
        ? 'No account exists yet: create the administrator who adds everyone else.'
        : 'Sign in to Profitis with your work email.';

  return (
    <div className="signin">
      <BrandPanel demoMode={demoMode} />

      <main className="signin-panel">
        <form className="signin-form" onSubmit={submit} aria-labelledby="login-title">
          <img className="signin-mark" src={markLight} alt="" width="56" height="56" />
          <h1 id="login-title">{title}</h1>
          <p className="signin-sub">{subtitle}</p>
          {setupRequired && !setupEnabled && mode === 'login' && (
            <p className="form-hint">
              No account exists yet. Create the first administrator from a terminal: <code>npm run create-admin --prefix server</code>.
            </p>
          )}

          {sent ? (
            <div className="signin-sent" role="status">
              <p>{sent}</p>
              <button type="button" className="signin-btn signin-btn-secondary" onClick={() => switchTo('login')}>
                Back to sign in
              </button>
            </div>
          ) : (
            <>
              {mode === 'setup' && (
                <>
                  <label className="signin-label" htmlFor="l-token">
                    Setup token (ADMIN_SETUP_TOKEN)
                  </label>
                  <input className="signin-input" id="l-token" type="password" value={form.token} onChange={set('token')} autoComplete="off" required />
                </>
              )}
              {(mode === 'setup' || mode === 'request') && (
                <>
                  <label className="signin-label" htmlFor="l-name">
                    Your name
                  </label>
                  <input className="signin-input" id="l-name" type="text" value={form.name} onChange={set('name')} autoComplete="name" required minLength={2} />
                </>
              )}
              <label className="signin-label" htmlFor="l-email">
                {mode === 'request' ? 'Work email' : 'Email'}
              </label>
              <input
                className="signin-input"
                id="l-email"
                type="email"
                value={form.email}
                onChange={set('email')}
                autoComplete={mode === 'request' ? 'email' : 'username'}
                placeholder="you@company.com"
                required
              />
              {mode === 'request' ? (
                <>
                  <label className="signin-label" htmlFor="l-note">
                    Note for the administrator <span className="signin-optional">(optional)</span>
                  </label>
                  <textarea
                    className="signin-input"
                    id="l-note"
                    rows={3}
                    maxLength={500}
                    value={form.note}
                    onChange={set('note')}
                    placeholder="For example: your team and what you need to do."
                  />
                </>
              ) : (
                <>
                  <label className="signin-label" htmlFor="l-password">
                    Password{mode === 'setup' ? ' (at least 12 characters)' : ''}
                  </label>
                  <input
                    className="signin-input"
                    id="l-password"
                    type="password"
                    value={form.password}
                    onChange={set('password')}
                    autoComplete={mode === 'setup' ? 'new-password' : 'current-password'}
                    required
                  />
                </>
              )}
              {error && (
                <p className="signin-error" role="alert">
                  {error}
                </p>
              )}
              <button className="signin-btn signin-btn-primary" type="submit" disabled={busy}>
                {busy ? 'Working…' : mode === 'setup' ? 'Create and sign in' : mode === 'request' ? 'Send request' : 'Sign in'}
              </button>
              {mode === 'login' && (
                <button type="button" className="signin-btn signin-btn-secondary" onClick={() => switchTo('request')}>
                  Request access
                </button>
              )}
              {mode === 'request' && (
                <button type="button" className="signin-btn signin-btn-secondary" onClick={() => switchTo('login')}>
                  I already have an account
                </button>
              )}
              {setupRequired && setupEnabled && mode !== 'request' && (
                <button type="button" className="signin-btn signin-btn-secondary" onClick={() => switchTo(mode === 'setup' ? 'login' : 'setup')}>
                  {mode === 'setup' ? 'I already have an account' : 'First-time setup'}
                </button>
              )}
            </>
          )}
        </form>
      </main>
    </div>
  );
}
