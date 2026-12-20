import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { hasRole, when, QUERY_STATUS } from '../format.js';
import { Wizard } from './wizard.js';
import { emailSentence, emailPath } from './flows.js';

// Supplier emails in Simple mode (reviewers act, as on the server): the list
// with the samples and "Paste an email", and one email at a time: what they
// asked, the agent's reply (or why a person must decide), send or leave it,
// done. A request to change bank details is never answered here: it goes to
// the bank-detail check. Everything through the existing endpoints.

export function EmailsPage({ user, onError, onExit, go }) {
  const [items, setItems] = useState(null);
  const [samples, setSamples] = useState([]);
  const [paste, setPaste] = useState(null);
  const [busy, setBusy] = useState(false);
  const canAct = hasRole(user, 'reviewer');
  useEffect(() => {
    Promise.all([api.queries({ limit: 50 }), api.querySamples().catch(() => [])])
      .then(([q, s]) => {
        setItems(q.items);
        setSamples(s);
      })
      .catch((err) => onError(err.message));
  }, [onError]);
  const add = async (call) => {
    setBusy(true);
    try {
      const d = await call();
      go({ screen: 'email', id: d.query._id, step: 1 });
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  };
  if (!items) return <p className="hint">Loading the supplier emails…</p>;
  return (
    <div className="flow-page">
      <button type="button" className="link wizard-exit" onClick={onExit}>
        ← Back to my tasks
      </button>
      <h1>Supplier emails</h1>
      <div className="cc-columns">
        <section className="cc-card cc-decisions" aria-labelledby="em-title">
          <div className="cc-card-head">
            <h2 id="em-title">Emails</h2>
          </div>
          {items.length ? (
            <ul className="cc-list flow-list">
              {items.map((q) => {
                const st = QUERY_STATUS[q.status] || QUERY_STATUS.received;
                return (
                  <li key={q._id}>
                    <span>
                      <strong>{q.subject || 'No subject'}</strong>
                      <br />
                      <span className="cc-muted">
                        {q.supplier?.name || q.from} · {when(q.createdAt)} · {st.label}
                      </span>
                    </span>
                    <button type="button" className="cc-btn cc-btn-small" onClick={() => go({ screen: 'email', id: q._id, step: 1 })}>
                      Open
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="cc-empty">No emails yet.</p>
          )}
        </section>
        {canAct && (
          <aside className="cc-aside">
            <section className="cc-card cc-side" aria-labelledby="em-add">
              <h2 id="em-add">Add a supplier email</h2>
              {samples.map((s) => (
                <button key={s.id} type="button" className="simple-sample" disabled={busy} onClick={() => add(() => api.processQuerySample(s.id))}>
                  <strong>{s.title}</strong>
                  <span className="hint">{s.hint}</span>
                </button>
              ))}
              {paste ? (
                <div className="flow-form">
                  <label>
                    <span className="field-label">From</span>
                    <input type="text" value={paste.from} onChange={(e) => setPaste({ ...paste, from: e.target.value })} placeholder="name@supplier.example" />
                  </label>
                  <label>
                    <span className="field-label">Subject</span>
                    <input type="text" value={paste.subject} onChange={(e) => setPaste({ ...paste, subject: e.target.value })} />
                  </label>
                  <label>
                    <span className="field-label">Message</span>
                    <textarea rows={6} value={paste.body} onChange={(e) => setPaste({ ...paste, body: e.target.value })} />
                  </label>
                  <button
                    type="button"
                    className="cc-btn cc-btn-primary"
                    disabled={busy || !paste.from.trim() || !paste.body.trim()}
                    onClick={() => add(() => api.processQuery(paste))}
                  >
                    Give it to the agent
                  </button>
                </div>
              ) : (
                <button type="button" className="cc-btn" onClick={() => setPaste({ from: '', subject: '', body: '' })}>
                  Paste an email
                </button>
              )}
            </section>
          </aside>
        )}
      </div>
    </div>
  );
}

const STEPS = [
  { key: 'asked', title: 'What they asked', hint: 'In one sentence, and the invoices' },
  { key: 'reply', title: 'The agent’s reply', hint: 'Or why a person decides' },
  { key: 'send', title: 'Send or pass on', hint: 'Your decision' },
  { key: 'done', title: 'Done', hint: 'What happened' },
];

export function EmailWizard({ route, go, user, onError, onExit }) {
  const [data, setData] = useState(null);
  const [reply, setReply] = useState('');
  const [note, setNote] = useState('');
  const [outcome, setOutcome] = useState(null);
  const [changed, setChanged] = useState(null);
  const [busy, setBusy] = useState(false);
  const step = route.step;
  const to = (n) => go({ screen: 'email', id: route.id, step: n });
  const canAct = hasRole(user, 'reviewer');

  const load = useCallback(async () => {
    const d = await api.query(route.id);
    setData(d);
    setReply(d.query.draft?.body || '');
  }, [route.id]);
  useEffect(() => {
    load().catch((err) => onError(err.message));
  }, [load, onError]);

  if (!data) return <p className="hint">Loading the email…</p>;
  const q = data.query;
  const path = emailPath(q);
  const reasons = q.decision?.reasons || [];
  const open = q.status === 'needs_person';
  const resolve = async (body, what) => {
    setBusy(true);
    try {
      await api.resolveQuery(q._id, body);
      setOutcome(what);
      await load();
      to(4);
    } catch (err) {
      if (err.status === 409) {
        await load();
        setChanged(err.message);
        to(1);
      } else onError(err.message);
    } finally {
      setBusy(false);
    }
  };
  // Process again (reviewers; the server allows it for failed emails and ones waiting for a person).
  const canRerun = canAct && ['failed', 'needs_person'].includes(q.status);
  const rerun = async () => {
    setBusy(true);
    setChanged(null);
    try {
      await api.rerunQuery(q._id);
      await load();
      setChanged('Processed again: this is the agent’s new reading.');
    } catch (err) {
      if (err.status === 409) {
        await load();
        setChanged(err.message);
      } else onError(err.message);
    } finally {
      setBusy(false);
    }
  };
  // The known supplier's bank-detail check (it says when no change is waiting), or the list.
  const bankScreen = () => go(q.supplier?.abn ? { screen: 'bank-change', abn: q.supplier.abn } : { screen: 'suppliers' });

  const nav =
    step === 1
      ? { next: { label: path === 'reply' ? 'See the reply' : 'Why a person decides', onClick: () => to(2) } }
      : step === 2
        ? { next: { label: open && canAct ? 'Decide' : 'Back to my tasks', onClick: () => (open && canAct ? to(3) : onExit()) }, back: { onClick: () => to(1) } }
        : step === 3
          ? { next: { hidden: true }, back: { onClick: () => to(2) } }
          : { next: { label: 'Back to supplier emails', onClick: () => go({ screen: 'emails' }) }, back: { hidden: true } };

  return (
    <Wizard title={q.subject || 'Supplier email'} steps={STEPS} step={Math.min(step, 4)} onExit={onExit} busy={busy} {...nav}>
      {step === 1 && (
        <div className="flow">
          {changed && (
            <p className="banner" role="alert">
              This email was handled meanwhile; here’s the latest. {changed}
            </p>
          )}
          <p className="review-sentence">{emailSentence(q)}</p>
          {canRerun && (
            <button type="button" className="link review-full" disabled={busy} onClick={rerun}>
              Process again: the agent reads this email again
            </button>
          )}
          {reasons.length > 0 && (
            <ul className="review-problems" aria-label="Problems">
              {reasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          )}
          {(q.matchedInvoices || []).length > 0 && (
            <ul className="cc-list">
              {q.matchedInvoices.map((m) => (
                <li key={m.invoiceNumber}>
                  <span>
                    <strong>{m.invoiceNumber}</strong>
                  </span>
                  <span className="cc-list-right">
                    {m.belongsToSender ? m.status?.replace(/_/g, ' ') : q.supplier ? 'not on file for this supplier' : 'not shown: sender not recognised'}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <details>
            <summary>The email as it came</summary>
            <pre className="letter">{q.body}</pre>
          </details>
        </div>
      )}

      {step === 2 && (
        <div className="flow">
          {path === 'bank' ? (
            <>
              <p className="review-problems flow-problems">
                This email asks to change bank or payment details. It is never answered here: bank details are only changed on the Suppliers page, by one person proposing and
                another approving, after checking with the supplier on a number already on file.
              </p>
              <button type="button" className="cc-btn" onClick={bankScreen}>
                Open the bank-detail check
              </button>
            </>
          ) : path === 'reply' ? (
            <>
              <p className="hint">
                <span className="cc-chip cc-chip-check">Written from the records</span> The agent wrote it from the accounts records; check it and edit it if needed.
              </p>
              <label className="field-label" htmlFor="em-reply">
                Reply to the supplier
              </label>
              <textarea id="em-reply" rows={10} value={reply} onChange={(e) => setReply(e.target.value)} disabled={!open || !canAct} />
            </>
          ) : (
            <>
              <p className="review-sentence">Needs a person: the agent did not draft a reply.</p>
              <ul className="review-problems">
                {(reasons.length ? reasons : ['The agent could not answer this from the records.']).map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
              {open && canAct && (
                <>
                  <label className="field-label" htmlFor="em-reply">
                    Write a reply (optional)
                  </label>
                  <textarea id="em-reply" rows={6} value={reply} onChange={(e) => setReply(e.target.value)} />
                </>
              )}
            </>
          )}
          {!open && <p className="hint">This email is {QUERY_STATUS[q.status]?.label?.toLowerCase() || q.status}: nothing more to decide.</p>}
          {!canAct && <p className="hint">A reviewer replies to supplier emails.</p>}
        </div>
      )}

      {step === 3 && open && canAct && (
        <div className="flow">
          {path !== 'bank' && (
            <button type="button" className="cc-btn cc-btn-primary" disabled={busy || !reply.trim()} onClick={() => resolve({ action: 'send', body: reply, note }, 'sent')}>
              Send the reply
            </button>
          )}
          <label className="field-label" htmlFor="em-note">
            Note (required to close without replying)
          </label>
          <input id="em-note" type="text" value={note} onChange={(e) => setNote(e.target.value)} />
          <div className="flow-buttons">
            <button type="button" className="cc-btn" disabled={busy || !note.trim()} onClick={() => resolve({ action: 'close', note }, 'closed')}>
              Close without replying
            </button>
            <button type="button" className="cc-btn" disabled={busy} onClick={() => (setOutcome('passed'), to(4))}>
              Pass to a person
            </button>
          </div>
          <p className="hint">“Pass to a person” leaves it waiting in Supplier emails for someone else.</p>
        </div>
      )}

      {step >= 4 && (
        <div className="flow" role="status">
          <p className="review-sentence">
            {outcome === 'sent'
              ? 'Sent. The reply is in the outbox, recorded under your name.'
              : outcome === 'closed'
                ? 'Closed without a reply, with your note.'
                : 'Left waiting for a person in Supplier emails.'}
          </p>
          <p className="hint">This is a sample outbox: nothing is actually emailed.</p>
        </div>
      )}
    </Wizard>
  );
}
