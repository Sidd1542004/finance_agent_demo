import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { day, zoned, hasRole, PAYMENT_STATUS, BANK_STATUS, NOTICE_KIND } from '../format.js';
import { money } from './flows.js';
import { PAYMENT_FILTERS, noticeDrafts } from './browse.js';

// Payment history (payers and approvers): every payment by status, each with its
// detail (bank status, reference, failure, notices). Payers draft notices to the
// supplier (POST /api/payments/:id/notices); approvers send or discard drafts, as
// on the Scheduled payments page. Reviewers get no payment notices in Simple mode.

export default function PaymentHistory({ user, onError, onExit, onScheduled }) {
  const [filter, setFilter] = useState('paid');
  const [list, setList] = useState(null);
  const [open, setOpen] = useState(null); // the payment's detail
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const canSend = hasRole(user, 'approver', 'admin');

  const load = useCallback(async () => setList((await api.payments(filter)).items), [filter]);
  useEffect(() => {
    setList(null);
    setOpen(null);
    load().catch((err) => onError(err.message));
  }, [load, onError]);
  const show = async (id) => {
    setMessage(null);
    try {
      setOpen(await api.payment(id));
    } catch (err) {
      onError(err.message);
    }
  };
  const act = async (fn, done) => {
    setBusy(true);
    try {
      await fn();
      setMessage(done);
      await show(open.payment._id);
    } catch (err) {
      setMessage(err.message);
    } finally {
      setBusy(false);
    }
  };

  const p = open?.payment;
  const notices = open?.notices || [];
  const drafts = noticeDrafts(p, notices, user);
  return (
    <div className="flow-page">
      <button type="button" className="link wizard-exit" onClick={onExit}>
        ← Back to my tasks
      </button>
      <div className="cc-hello">
        <h1>Payment history</h1>
        <div className="cc-hello-actions">
          <button type="button" className="cc-btn" onClick={onScheduled}>
            Scheduled payments
          </button>
        </div>
      </div>
      <div className="cc-columns">
        <section className="cc-card cc-decisions" aria-labelledby="ph-list">
          <h2 id="ph-list">Payments</h2>
          <label className="browse-filters">
            <span className="field-label">Status</span>
            <select value={filter} onChange={(e) => setFilter(e.target.value)}>
              {PAYMENT_FILTERS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {!list ? (
            <p className="cc-muted">Loading the payments…</p>
          ) : list.length === 0 ? (
            <p className="cc-muted" role="status">
              No payment with this status.
            </p>
          ) : (
            <ul className="cc-list flow-list">
              {list.map((x) => (
                <li key={x._id}>
                  <span>
                    <strong>{x.invoiceNumber}</strong> {x.vendorName || ''}
                    <br />
                    <span className="cc-muted">
                      {x.method}, {PAYMENT_STATUS[x.status]?.label || x.status}
                      {x.paidOn ? `, paid ${day(x.paidOn)}` : x.scheduledFor ? `, for ${day(x.scheduledFor)}` : ''}
                    </span>
                  </span>
                  <span className="cc-list-right">
                    {money(x.amount, x.currency)}
                    <button type="button" className="cc-btn cc-btn-small" onClick={() => show(x._id)}>
                      Details
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <aside className="cc-aside">
          <section className="cc-card cc-side" aria-labelledby="ph-detail">
            <h2 id="ph-detail">{p ? `${p.invoiceNumber}: ${PAYMENT_STATUS[p.status]?.label || p.status}` : 'Details'}</h2>
            {!p ? (
              <p className="cc-muted">Choose a payment to see its details.</p>
            ) : (
              <>
                {message && (
                  <p className="hint" role="status">
                    {message}
                  </p>
                )}
                <dl className="flow-dl">
                  {[
                    ['Amount', money(p.amount)],
                    ['Method', p.method],
                    ['Scheduled for', p.scheduledAt ? zoned(p.scheduledAt, p.timeZone || open.paymentCalendar?.timeZone) : p.scheduledFor ? day(p.scheduledFor) : null],
                    ['Scheduled by', p.scheduledBy],
                    ['Reference', p.reference],
                    ['Paid', p.paidAmount ? money(p.paidAmount) : null],
                    ['Paid on', p.paidOn ? day(p.paidOn) : null],
                    ['Bank status', open.bankTransaction ? BANK_STATUS[open.bankTransaction.status]?.label || open.bankTransaction.status : null],
                    ['Why it failed', p.failure?.reason],
                  ]
                    .filter(([, v]) => v)
                    .map(([k, v]) => (
                      <div key={k}>
                        <dt>{k}</dt>
                        <dd>{v}</dd>
                      </div>
                    ))}
                </dl>
                <h3>Notices to the supplier</h3>
                {notices.length === 0 ? (
                  <p className="cc-muted">None.</p>
                ) : (
                  <ul className="cc-list">
                    {notices.map((n) => (
                      <li key={n._id}>
                        <span>
                          {NOTICE_KIND[n.kind] || n.kind}: {n.status}
                        </span>
                        <span className="cc-list-right">
                          {n.status === 'draft' && canSend && (
                            <button type="button" className="cc-btn cc-btn-small cc-btn-primary" disabled={busy} onClick={() => act(() => api.sendNotice(n._id), 'Notice sent.')}>
                              Send
                            </button>
                          )}
                          {n.status === 'draft' && hasRole(user, 'payer', 'approver') && (
                            <button
                              type="button"
                              className="cc-btn cc-btn-small"
                              disabled={busy}
                              onClick={() => {
                                const note = window.prompt('Why is this notice not being sent?');
                                if (note) act(() => api.discardNotice(n._id, note), 'Notice discarded.');
                              }}
                            >
                              Discard
                            </button>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {drafts.map((d) => (
                  <button
                    key={d.kind}
                    type="button"
                    className="cc-btn"
                    disabled={busy}
                    onClick={() => act(() => api.draftNotice(p._id, d.kind), 'Notice drafted. An approver sends it.')}
                  >
                    {d.label}
                  </button>
                ))}
              </>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
