import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { day, zoned, hasRole, NOTICE_KIND, PAYMENT_STATUS } from '../format.js';
import { PAYMENT_ACTIONS, money } from './flows.js';

// Scheduled payments (Simple mode): each one with what may be done to it now
// (the invoice's own actions: reschedule, cancel with a note, record a manual
// payment), one decision at a time, and the payment notices waiting for
// approval (approvers and administrators send them, as on the Payments screen).
// Everything goes through the existing endpoints, unchanged.

export default function ScheduledPayments({ user, onError, onExit, onRunPayments, onHistory }) {
  const [list, setList] = useState(null);
  const [notices, setNotices] = useState({ items: [] });
  const [open, setOpen] = useState(null); // { payment, detail }
  const [doing, setDoing] = useState(null); // action id
  const [form, setForm] = useState({});
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const [timeZone, setTimeZone] = useState(undefined); // the payment calendar's, as in Full view
  const canSend = hasRole(user, 'approver', 'admin');
  const canDiscard = hasRole(user, 'payer', 'reviewer', 'approver');

  const load = useCallback(async () => {
    const [l, n, cal] = await Promise.all([api.payments('queued'), api.paymentNotices('draft').catch(() => ({ items: [] })), api.paymentCalendar().catch(() => null)]);
    setTimeZone(cal?.timeZone);
    setList(l.items);
    setNotices(n);
  }, []);
  useEffect(() => {
    load().catch((err) => onError(err.message));
  }, [load, onError]);

  const choose = async (payment) => {
    setMessage(null);
    setDoing(null);
    try {
      setOpen({ payment, detail: await api.invoice(payment.invoiceId) });
    } catch (err) {
      onError(err.message);
    }
  };
  const start = (a) => {
    const p = open.payment;
    setDoing(a);
    setForm(
      a.id === 'record_payment'
        ? { amount: Math.round((p.amount - (p.paidAmount || 0)) * 100) / 100, paidOn: new Date().toISOString().slice(0, 10), method: p.method, reference: '', note: '' }
        : { scheduledFor: p.scheduledFor || '', method: p.method, note: '' },
    );
  };
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const confirm = async () => {
    setBusy(true);
    try {
      const body = doing.id === 'record_payment' ? { ...form, amount: Number(form.amount) } : form;
      await api.action(open.payment.invoiceId, doing.id, body);
      setMessage({ ok: true, text: `${doing.label}: done for ${open.payment.invoiceNumber}.` });
      setOpen(null);
      setDoing(null);
      await load();
    } catch (err) {
      setMessage({ ok: false, text: err.status === 409 ? `This payment changed; here’s the latest. ${err.message}` : err.message });
      if (err.status === 409) {
        await load();
        setOpen(null);
        setDoing(null);
      }
    } finally {
      setBusy(false);
    }
  };
  const notice = async (id, kind) => {
    setBusy(true);
    try {
      if (kind === 'send') await api.sendNotice(id);
      else {
        const note = window.prompt('Why is this notice not being sent?');
        if (!note) return;
        await api.discardNotice(id, note);
      }
      await load();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (!list) return <p className="hint">Loading the scheduled payments…</p>;
  const actions = open
    ? Object.keys(PAYMENT_ACTIONS)
        .map((id) => (open.detail.actions || []).find((a) => a.id === id && a.enabled && a.permitted))
        .filter(Boolean)
        .map((a) => ({ ...a, ...PAYMENT_ACTIONS[a.id] }))
    : [];
  const noteNeeded = doing && (doing.noteRequired || doing.id === 'cancel_payment');
  const ready = doing && (!noteNeeded || String(form.note || '').trim()) && (doing.id !== 'record_payment' || (String(form.reference || '').trim() && Number(form.amount) > 0));

  return (
    <div className="flow-page">
      <button type="button" className="link wizard-exit" onClick={onExit}>
        ← Back to my tasks
      </button>
      <div className="cc-hello">
        <h1>Scheduled payments</h1>
        {onHistory && (
          <div className="cc-hello-actions">
            <button type="button" className="cc-btn" onClick={onHistory}>
              Payment history
            </button>
          </div>
        )}
      </div>
      {message && (
        <p className={message.ok ? 'banner banner-ok' : 'banner'} role={message.ok ? 'status' : 'alert'}>
          {message.text}
        </p>
      )}
      <div className="cc-columns">
        <section className="cc-card cc-decisions" aria-labelledby="sp-title">
          <div className="cc-card-head">
            <h2 id="sp-title">Waiting to be sent</h2>
            {hasRole(user, 'payer') && (
              <button type="button" className="cc-link" onClick={onRunPayments}>
                Prepare the payment run
              </button>
            )}
          </div>
          {list.length ? (
            <ul className="cc-list flow-list">
              {list.map((p) => (
                <li key={p._id} className={open?.payment._id === p._id ? 'flow-list-on' : undefined}>
                  <span>
                    <strong>{p.invoiceNumber}</strong> {p.vendorName}
                    <br />
                    <span className="cc-muted">
                      {p.method}
                      {p.route === 'bank' ? ', through the simulated bank' : ', paid outside the system'} ·{' '}
                      {p.scheduledAt ? zoned(p.scheduledAt, p.timeZone || timeZone) : day(p.scheduledFor)}
                    </span>
                  </span>
                  <span className="cc-list-right">
                    {money(p.amount, p.currency)}
                    <br />
                    <button type="button" className="cc-btn cc-btn-small" onClick={() => choose(p)}>
                      Open
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="cc-empty" role="status">
              No payment is scheduled.
            </p>
          )}
        </section>

        <aside className="cc-aside">
          {open && (
            <section className="cc-card cc-side" aria-labelledby="sp-open">
              <h2 id="sp-open">
                {open.payment.invoiceNumber} · {money(open.payment.amount, open.payment.currency)}
              </h2>
              <p>
                {PAYMENT_STATUS[open.payment.status]?.label || open.payment.status}, {open.payment.method}, scheduled by {open.payment.scheduledBy}.
              </p>
              {!doing &&
                (actions.length ? (
                  actions.map((a) => (
                    <button key={a.id} type="button" className="cc-btn" onClick={() => start(a)}>
                      {a.label}
                    </button>
                  ))
                ) : (
                  <p className="cc-muted">There is nothing for you to do with this payment now.</p>
                ))}
              {doing && (
                <div className="flow-form">
                  <p>
                    <strong>{doing.label}.</strong> {doing.help}
                  </p>
                  {doing.id === 'reschedule_payment' && (
                    <label>
                      <span className="field-label">Pay on</span>
                      <input type="date" value={form.scheduledFor} onChange={set('scheduledFor')} />
                    </label>
                  )}
                  {doing.id === 'record_payment' && (
                    <>
                      <label>
                        <span className="field-label">Amount paid</span>
                        <input type="number" step="0.01" min="0" value={form.amount} onChange={set('amount')} />
                      </label>
                      <label>
                        <span className="field-label">Paid on</span>
                        <input type="date" value={form.paidOn} onChange={set('paidOn')} />
                      </label>
                      <label>
                        <span className="field-label">Reference (required)</span>
                        <input type="text" value={form.reference} onChange={set('reference')} />
                      </label>
                    </>
                  )}
                  <label>
                    <span className="field-label">Note{noteNeeded ? ' (required)' : ' (optional)'}</span>
                    <input type="text" value={form.note} onChange={set('note')} />
                  </label>
                  <div className="flow-buttons">
                    <button type="button" className="cc-btn cc-btn-primary" disabled={!ready || busy} onClick={confirm}>
                      {busy ? 'Working…' : `Confirm: ${doing.label}`}
                    </button>
                    <button type="button" className="cc-btn" disabled={busy} onClick={() => setDoing(null)}>
                      Back
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}

          <section className="cc-card cc-side" aria-labelledby="sp-notices">
            <h2 id="sp-notices">Notices to suppliers waiting for approval</h2>
            {notices.items.length ? (
              notices.items.map((n) => (
                <div key={n._id} className="flow-notice">
                  <p>
                    <strong>{NOTICE_KIND[n.kind] || n.kind}</strong> to {n.to}
                  </p>
                  <details>
                    <summary>{n.subject}</summary>
                    <pre className="letter">{n.body}</pre>
                  </details>
                  <div className="flow-buttons">
                    {canSend && (
                      <button type="button" className="cc-btn cc-btn-small cc-btn-primary" disabled={busy} onClick={() => notice(n._id, 'send')}>
                        Approve and send
                      </button>
                    )}
                    {canDiscard && (
                      <button type="button" className="cc-btn cc-btn-small" disabled={busy} onClick={() => notice(n._id, 'discard')}>
                        Discard
                      </button>
                    )}
                  </div>
                  {!canSend && <p className="cc-muted">An approver or administrator approves and sends notices.</p>}
                </div>
              ))
            ) : (
              <p className="cc-muted">None waiting.</p>
            )}
            {notices.delivery?.note && <p className="cc-muted">{notices.delivery.note}</p>}
          </section>
        </aside>
      </div>
    </div>
  );
}
