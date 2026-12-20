import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { money, day, STATUS, hasRole } from '../format.js';
import { Decisions } from './dashboard.js';
import { InvoiceFindings } from './InvoiceFindings.jsx';
import { EditFields, editableFrom, Disputes } from '../views/Invoices.jsx';
import { decideOptions, isConflict } from './review.js';
import { statusSentence } from './plain.js';
import { STATUS_FILTERS, filterInvoices, pageActions, askPresets } from './browse.js';
import { AskPanel } from './AskPanel.jsx';

// The invoices page (reviewers, approvers, payers): the person's queue, then every
// invoice they may see, searchable by number or supplier and filtered by status.
// Each opens the invoice page. Reads GET /api/invoices (any role), page by page.

const MAX_PAGES = 10; // 200 a page: up to 2,000 invoices

export function InvoicesPage({ data, user, onReview, onOpen, onAdd, onEmails, onExit }) {
  const rows = data?.dashboard?.decisions || [];
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  useEffect(() => {
    let stop = false;
    (async () => {
      const all = [];
      let before = null;
      for (let i = 0; i < MAX_PAGES; i += 1) {
        const page = await api.invoices({ filter: 'all', limit: 200, ...(before ? { before } : {}) });
        all.push(...page.items);
        before = page.nextCursor;
        if (!before) break;
      }
      if (!stop) setItems(all);
    })().catch((err) => !stop && setError(err.message));
    return () => {
      stop = true;
    };
  }, []);
  const shown = items ? filterInvoices(items, { search, status }) : [];
  return (
    <div className="flow-page cc">
      <button type="button" className="link wizard-exit" onClick={onExit}>
        ← Back to my tasks
      </button>
      <div className="cc-hello">
        <h1>Invoices</h1>
        <div className="cc-hello-actions">
          {hasRole(user, 'reviewer') && (
            <button type="button" className="cc-btn" onClick={onEmails}>
              Supplier emails
            </button>
          )}
          {hasRole(user, 'reviewer') && (
            <button type="button" className="cc-btn cc-btn-primary" onClick={onAdd}>
              Add an invoice
            </button>
          )}
        </div>
      </div>
      {rows.length > 0 && <Decisions rows={rows} onReview={onReview} onReviewAll={() => rows[0] && onReview(rows[0].id)} />}
      <section className="cc-card" aria-labelledby="all-invoices">
        <h2 id="all-invoices">All invoices</h2>
        <div className="flow-fields browse-filters">
          <label>
            <span className="field-label">Search by number or supplier</span>
            <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="SCP-7731 or Bluegum" />
          </label>
          <label>
            <span className="field-label">Status</span>
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              {STATUS_FILTERS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {error ? (
          <p className="banner banner-error">{error}</p>
        ) : !items ? (
          <p className="cc-muted">Loading the invoices…</p>
        ) : shown.length === 0 ? (
          <p className="cc-muted" role="status">
            No invoice matches.
          </p>
        ) : (
          <>
            <p className="cc-muted" role="status">
              {shown.length} of {items.length} invoices
            </p>
            <ul className="cc-list flow-list browse-list">
              {shown.map((inv) => {
                const e = inv.extracted || {};
                return (
                  <li key={inv._id}>
                    <span>
                      <strong>{e.invoiceNumber || 'No number'}</strong> {e.vendorName || 'Unknown supplier'}
                      <br />
                      <span className="cc-muted">
                        {STATUS[inv.status]?.label || inv.status}
                        {inv.due?.date ? ` · due ${day(inv.due.date)}` : ''}
                      </span>
                    </span>
                    <span className="cc-list-right">
                      {money(e.total, e.currency || 'AUD')}
                      <button type="button" className="cc-btn cc-btn-small" onClick={() => onOpen(inv._id)}>
                        Open
                      </button>
                    </span>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}

// One invoice in Simple style: what the agent found (problems first), the
// documents and the history, a Review button when it is in this person's queue,
// and More actions: whatever POST /api/invoices/:id/actions/:action allows this
// person now (reverse approval, reopen, cancel, mark the payment failed, recovery,
// edit fields, link a PO, process again). The server checks the role, the note,
// the status (compare-and-set) and segregation of duties, and audits it.
export function InvoicePage({ route, user, onError, onExit, onReview }) {
  const id = route.id;
  const [detail, setDetail] = useState(null);
  const [state, setState] = useState(null);
  const [history, setHistory] = useState([]);
  const [doing, setDoing] = useState(null);
  const [note, setNote] = useState('');
  const [fields, setFields] = useState({});
  const [poNumber, setPoNumber] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  const load = useCallback(
    () =>
      Promise.all([api.invoice(id), api.invoiceState(id), api.audit({ subjectId: id, limit: 100 }).catch(() => ({ items: [] }))]).then(([d, s, h]) => {
        setDetail(d);
        setState(s);
        setHistory(h.items || []);
      }),
    [id],
  );
  useEffect(() => {
    load().catch((err) => onError(err.message));
  }, [load, onError]);

  if (!detail || !state) return <p className="hint">Loading the invoice…</p>;
  const inv = detail.invoice;
  const e = inv.extracted || {};
  const actions = pageActions(detail);
  const inQueue = decideOptions(detail, user).length > 0;
  const pos = [...(inv.match?.suggestions || []).map((x) => x.poNumber), ...(detail.linkablePos || []).map((x) => x.poNumber)].filter((v, i, a) => v && a.indexOf(v) === i);

  const start = (a) => {
    setMessage(null);
    setDoing(a);
    setNote('');
    if (a.id === 'edit_fields') setFields(editableFrom(e));
    if (a.id === 'link_po') setPoNumber(pos[0] || '');
  };
  const confirm = async () => {
    setBusy(true);
    try {
      const body = { note: note.trim() };
      if (doing.id === 'edit_fields') body.fields = fields;
      if (doing.id === 'link_po') body.poNumber = poNumber;
      await api.action(id, doing.id, body);
      setMessage({ ok: true, text: `${doing.label}: done.` });
      setDoing(null);
      await load();
    } catch (err) {
      if (isConflict(err)) {
        await load().catch(() => {});
        setDoing(null);
        setMessage({ ok: false, text: `This invoice changed; here’s the latest. ${err.message}` });
      } else setMessage({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  };
  const noteMissing = doing?.noteRequired && !note.trim();

  return (
    <div className="flow-page">
      <button type="button" className="link wizard-exit" onClick={onExit}>
        ← Back to the invoices
      </button>
      <h1>
        {e.invoiceNumber || 'Invoice'}
        {e.vendorName ? ` from ${e.vendorName}` : ''}
      </h1>
      {message && (
        <p className={message.ok ? 'banner' : 'banner banner-error'} role={message.ok ? 'status' : 'alert'}>
          {message.text}
        </p>
      )}
      <div className="cc-columns">
        <section className="cc-card cc-decisions invoice-page review-found" aria-label="What the agent found">
          <InvoiceFindings detail={detail} state={state} history={history} unreadHint={actions.some((a) => a.id === 'rerun') ? 'Choose “Process again” below.' : ''} />
          {inQueue && (
            <div className="flow-buttons">
              <button type="button" className="cc-btn cc-btn-primary" onClick={() => onReview(id)}>
                Review this invoice
              </button>
            </div>
          )}
          {hasRole(user, 'reviewer') && <Disputes invoiceId={inv._id} user={user} onError={onError} />}
        </section>
        <aside className="cc-aside">
          <section className="cc-card cc-side" aria-labelledby="inv-more">
            <h2 id="inv-more">More actions</h2>
            <p className="cc-muted">{statusSentence(inv.status)}</p>
            {actions.length === 0 ? (
              <p className="cc-muted">Nothing else you can do to this invoice now.</p>
            ) : !doing ? (
              <div className="flow-buttons flow-buttons-column">
                {actions.map((a) => (
                  <button key={a.id} type="button" className="cc-btn" onClick={() => start(a)}>
                    {a.label}
                  </button>
                ))}
              </div>
            ) : (
              <div className="flow-form">
                <p>
                  <strong>{doing.label}</strong>. {doing.help}
                </p>
                {doing.id === 'edit_fields' && <EditFields fields={fields} setFields={setFields} />}
                {doing.id === 'link_po' && (
                  <label>
                    <span className="field-label">Purchase order</span>
                    <select value={poNumber} onChange={(ev) => setPoNumber(ev.target.value)}>
                      {pos.map((po) => (
                        <option key={po}>{po}</option>
                      ))}
                    </select>
                  </label>
                )}
                <label>
                  <span className="field-label">Note for the record{doing.noteRequired ? ' (required)' : ' (optional)'}</span>
                  <textarea rows={3} value={note} maxLength={1000} onChange={(ev) => setNote(ev.target.value)} />
                </label>
                <div className="flow-buttons">
                  <button type="button" className="cc-btn" onClick={() => setDoing(null)} disabled={busy}>
                    Back
                  </button>
                  <button type="button" className="cc-btn cc-btn-primary" onClick={confirm} disabled={busy || noteMissing || (doing.id === 'link_po' && !poNumber)}>
                    {busy ? 'Working…' : `Confirm: ${doing.label}`}
                  </button>
                </div>
              </div>
            )}
          </section>
          <AskPanel presets={askPresets(inv)} onError={onError} compact />
        </aside>
      </div>
    </div>
  );
}
