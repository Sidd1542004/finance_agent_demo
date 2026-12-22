import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { day, hasRole, LINE_STATUS, REPORT_STATUS, STATEMENT_STATUS, when } from '../format.js';
import { statementRights, recentMonths } from './browse.js';
import { openLines, lineNoteNeeded, remainingText, money } from './flows.js';

// Bank reconciliation in Simple mode (payers decide, as on the server): one
// unmatched statement line at a time, with the agent's suggested match and its
// reason: Confirm, Not this one (a note), or Leave for later; then Done with
// what is left. Every decision through the existing endpoint
// (POST /api/statements/:id/lines/:n/resolution), recorded under the person.

export function ReconcileWizard({ user, onError, onExit }) {
  const [lines, setLines] = useState(null);
  const [at, setAt] = useState(0);
  const [skipped, setSkipped] = useState([]);
  const [note, setNote] = useState('');
  const [done, setDone] = useState([]);
  const [changed, setChanged] = useState(null);
  const [sample, setSample] = useState(null);
  const [busy, setBusy] = useState(false);
  const canAct = hasRole(user, 'payer');

  const load = useCallback(async () => {
    const list = await api.statements({ limit: 50 });
    const waiting = list.items.filter((s) => s.status === 'needs_person');
    const full = await Promise.all(waiting.map((s) => api.statement(s._id)));
    setLines(openLines(full.map((d) => d.statement)));
    setAt(0);
  }, []);
  useEffect(() => {
    load().catch((err) => onError(err.message));
    api
      .statementSample()
      .then(setSample)
      .catch(() => {});
  }, [load, onError]);

  if (!lines) return <p className="hint">Loading the statement lines…</p>;
  const queue = lines.filter((l) => !skipped.includes(`${l.statementId}:${l.n}`));
  const current = queue[at] || null;
  const answer = async (action) => {
    setBusy(true);
    setChanged(null);
    try {
      await api.resolveLine(current.statementId, current.n, { action, note: note.trim() });
      setDone((d) => [...d, { ...current, action }]);
      setNote('');
      await load();
    } catch (err) {
      if (err.status === 409) {
        setChanged(err.message);
        await load();
      } else onError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const addSample = async () => {
    setBusy(true);
    try {
      await api.processStatementSample(sample.id);
      await load();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const l = current?.line;
  const cand = l?.candidate;

  return (
    <div className="flow-page">
      <button type="button" className="link wizard-exit" onClick={onExit}>
        ← Back to my tasks
      </button>
      <h1>Bank reconciliation</h1>
      {changed && (
        <p className="banner" role="alert">
          This line changed meanwhile; here’s the latest. {changed}
        </p>
      )}
      {current ? (
        <section className="cc-card cc-side flow-line" aria-labelledby="rl-title">
          <p className="cc-muted">
            Line {queue.indexOf(current) + 1} of {queue.length} waiting
          </p>
          <h2 id="rl-title">
            {l.amount < 0 ? money(Math.abs(l.amount)) : `+${money(l.amount)}`} {l.amount < 0 ? 'out' : 'in'}
            {l.date ? `, ${day(l.date)}` : ''}
          </h2>
          <p className="flow-desc">{l.description || 'No description'}</p>
          <p className={`cc-chip cc-chip-${l.status === 'suggested' ? 'check' : 'suspicious'}`}>{LINE_STATUS[l.status]?.label || l.status}</p>
          <ul className="review-problems flow-problems">
            <li>{l.reason}</li>
          </ul>
          {cand ? (
            <p>
              The agent suggests invoice <strong>{cand.invoiceNumber}</strong>
              {cand.vendorName ? ` from ${cand.vendorName}` : ''}
              {Number.isFinite(cand.amount) ? `, ${money(cand.amount)}` : ''}.
            </p>
          ) : (
            <p>The agent found no invoice to match this line to.</p>
          )}
          {l.aiNote && <p className="cc-muted">AI note: {l.aiNote}</p>}
          {canAct ? (
            <>
              <label className="field-label" htmlFor="rl-note">
                Note {cand && !lineNoteNeeded(l, 'confirm') ? '(required for Not this one)' : '(required)'}
              </label>
              <input id="rl-note" type="text" value={note} onChange={(e) => setNote(e.target.value)} />
              <div className="flow-buttons">
                {cand && (
                  <button type="button" className="cc-btn cc-btn-primary" disabled={busy || (lineNoteNeeded(l, 'confirm') && !note.trim())} onClick={() => answer('confirm')}>
                    Confirm: {cand.invoiceNumber}
                  </button>
                )}
                <button type="button" className="cc-btn" disabled={busy || !note.trim()} onClick={() => answer('dismiss')}>
                  Not this one
                </button>
                <button type="button" className="cc-btn" disabled={busy} onClick={() => setSkipped((s) => [...s, `${current.statementId}:${current.n}`])}>
                  Leave for later
                </button>
              </div>
            </>
          ) : (
            <p className="hint">A payer matches or dismisses bank lines.</p>
          )}
        </section>
      ) : (
        <section className="cc-card cc-side" role="status">
          <h2>Done</h2>
          {done.length > 0 && (
            <ul className="cc-list">
              {done.map((d) => (
                <li key={`${d.statementId}:${d.n}`}>
                  <span>{d.line.description}</span>
                  <span className="cc-list-right">{d.action === 'confirm' ? `matched to ${d.line.candidate?.invoiceNumber}` : 'not matched'}</span>
                </li>
              ))}
            </ul>
          )}
          <p>{remainingText(lines.length)}</p>
          {skipped.length > 0 && <p className="cc-muted">{skipped.length} left for later.</p>}
          {!lines.length && !done.length && canAct && sample && (
            <button type="button" className="cc-btn" disabled={busy} onClick={addSample}>
              Reconcile the sample statement
            </button>
          )}
        </section>
      )}
      <Statements user={user} onError={onError} onChanged={load} />
    </div>
  );
}

// Bank statements: payers upload a file or paste the text (POST /api/statements),
// and process again one that could not be reconciled (POST /api/statements/:id/rerun);
// its lines then come up one at a time above. Approvers see the list.
function Statements({ user, onError, onChanged }) {
  const rights = statementRights(user);
  const [items, setItems] = useState(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const load = useCallback(async () => setItems((await api.statements({ limit: 20 })).items), []);
  useEffect(() => {
    load().catch((err) => onError(err.message));
  }, [load, onError]);
  const run = async (fn, done) => {
    setBusy(true);
    setMessage(null);
    try {
      await fn();
      setMessage(done);
      await Promise.all([load(), onChanged()]);
    } catch (err) {
      setMessage(err.status === 409 ? `This statement changed; here’s the latest. ${err.message}` : err.message);
      await load().catch(() => {});
    } finally {
      setBusy(false);
    }
  };
  if (!rights.canLook) return null;
  return (
    <section className="cc-card cc-side statements" aria-labelledby="st-head">
      <h2 id="st-head">Bank statements</h2>
      {message && (
        <p className="hint" role="status">
          {message}
        </p>
      )}
      {rights.canUpload && (
        <div className="flow-form">
          <label>
            <span className="field-label">Upload a statement (CSV or PDF)</span>
            <input
              type="file"
              accept=".csv,.pdf,.txt,text/csv,application/pdf,text/plain"
              disabled={busy}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) run(() => api.processStatementFile(f), `${f.name}: read. Its lines are above.`);
              }}
            />
          </label>
          <label>
            <span className="field-label">Or paste the statement</span>
            <textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder="Date, Description, Amount" />
          </label>
          <div className="flow-buttons">
            <button
              type="button"
              className="cc-btn cc-btn-primary"
              disabled={busy || !text.trim()}
              onClick={() =>
                run(async () => {
                  await api.processStatementText(text);
                  setText('');
                }, 'The pasted statement was read. Its lines are above.')
              }
            >
              Read the pasted statement
            </button>
          </div>
        </div>
      )}
      {!items ? (
        <p className="cc-muted">Loading the statements…</p>
      ) : items.length === 0 ? (
        <p className="cc-muted">No statement yet.</p>
      ) : (
        <ul className="cc-list flow-list">
          {items.map((st) => (
            <li key={st._id}>
              <span>
                <strong>{st.source?.filename || st.filename || 'Statement'}</strong>
                <br />
                <span className="cc-muted">
                  {STATEMENT_STATUS[st.status]?.label || st.status}, {when(st.createdAt)}
                </span>
              </span>
              <span className="cc-list-right">
                {rights.canRerun && st.status === 'failed' && (
                  <button type="button" className="cc-btn cc-btn-small" disabled={busy} onClick={() => run(() => api.rerunStatement(st._id), 'Processed again.')}>
                    Process again
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {!rights.canUpload && <p className="hint">A payer uploads statements and matches the lines.</p>}
    </section>
  );
}

export function ReportsPage({ user, onError, onExit }) {
  const [report, setReport] = useState(undefined);
  const [past, setPast] = useState([]);
  const [summary, setSummary] = useState(null);
  const [writing, setWriting] = useState(false);
  const [months] = useState(() => recentMonths());
  const [month, setMonth] = useState(months[0].value);
  // The existing month-end report service (POST /api/reports), for the month chosen.
  const canWrite = hasRole(user, 'approver', 'admin');
  const loadPast = useCallback(async () => {
    const r = await api.reports({ limit: 24 });
    setPast(r.items);
    return r.items;
  }, []);
  const generate = async () => {
    setWriting(true);
    try {
      setReport(await api.writeReport(month));
      await loadPast();
    } catch (err) {
      onError(err.message);
    } finally {
      setWriting(false);
    }
  };
  const openReport = async (id) => {
    try {
      setReport(await api.report(id));
    } catch (err) {
      onError(err.message);
    }
  };
  useEffect(() => {
    loadPast()
      .then(async (items) => setReport(items[0] ? await api.report(items[0]._id) : null))
      .catch((err) => onError(err.message));
    api
      .dailySummary()
      .then(setSummary)
      .catch((err) => onError(err.message));
  }, [onError, loadPast]);
  const rep = report?.report;
  const f = rep?.figures;
  return (
    <div className="flow-page">
      <button type="button" className="link wizard-exit" onClick={onExit}>
        ← Back to my tasks
      </button>
      <h1>Reports</h1>
      <div className="cc-columns">
        <section className="cc-card cc-side cc-decisions" aria-labelledby="rp-month">
          <h2 id="rp-month">Month-end report{f?.label ? `: ${f.label}` : ''}</h2>
          {report === undefined ? (
            <p className="cc-muted">Loading…</p>
          ) : rep ? (
            <>
              <p className="cc-muted">
                {REPORT_STATUS[rep.status]?.label || rep.status}, written {when(rep.createdAt)}.
              </p>
              {rep.commentary?.text && (
                <>
                  <p>{rep.commentary.text}</p>
                  <p className="cc-muted">{rep.commentary.method === 'groq' ? 'AI-written, checked against the figures below.' : 'Standard wording, from the figures below.'}</p>
                </>
              )}
              {f && (
                <dl className="flow-dl">
                  {[
                    ['Invoices received', f.invoices?.received],
                    ['Value received', money(f.invoices?.valueReceived)],
                    ['Approved by a person', f.invoices?.approvedByPerson],
                    ['Waiting for a decision', f.invoices?.waiting],
                    ['Rejected', f.invoices?.rejected],
                    ['Paid', money(f.payments?.paidValue)],
                    ['Still to pay', money(f.payments?.outstandingValue)],
                    ['Supplier emails received', f.queries?.received],
                    ['Bank lines matched', f.bank?.linesMatched],
                  ]
                    .filter(([, v]) => v !== undefined && v !== null)
                    .map(([k, v]) => (
                      <div key={k}>
                        <dt>{k}</dt>
                        <dd>{v}</dd>
                      </div>
                    ))}
                </dl>
              )}
            </>
          ) : (
            <p>No month-end report has been written yet.</p>
          )}
          {canWrite && report !== undefined && (
            <div className="flow-fields">
              <label>
                <span className="field-label">Month</span>
                <select value={month} onChange={(e) => setMonth(e.target.value)} disabled={writing}>
                  {months.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="flow-buttons">
                <button type="button" className="cc-btn cc-btn-primary" onClick={generate} disabled={writing}>
                  {writing ? 'Writing the report…' : 'Generate report'}
                </button>
              </div>
            </div>
          )}
          {past.length > 0 && (
            <>
              <h3>Past reports</h3>
              <ul className="cc-list flow-list reports-past">
                {past.map((r) => (
                  <li key={r._id}>
                    <span>
                      <strong>{r.figures?.label || r.month}</strong>
                      <br />
                      <span className="cc-muted">
                        {REPORT_STATUS[r.status]?.label || r.status}, written {when(r.createdAt)}
                      </span>
                    </span>
                    <span className="cc-list-right">
                      {rep && String(rep._id) === String(r._id) ? (
                        <span className="cc-muted">Shown</span>
                      ) : (
                        <button type="button" className="cc-btn cc-btn-small" onClick={() => openReport(r._id)}>
                          Open
                        </button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
        <aside className="cc-aside">
          <section className="cc-card cc-side" aria-labelledby="rp-daily">
            <h2 id="rp-daily">Daily summary</h2>
            {summary ? (
              <>
                <p>
                  <strong>{summary.subject}</strong>
                </p>
                <pre className="letter flow-letter">{summary.text}</pre>
                <p className="cc-muted">As it would be emailed this morning. Nothing is sent from here.</p>
              </>
            ) : (
              <p className="cc-muted">Loading…</p>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
