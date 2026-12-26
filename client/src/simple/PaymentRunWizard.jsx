import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { day, hasRole, zoned } from '../format.js';
import { Wizard } from './wizard.js';
import { dueList, paymentWarnings, chequeWarning, cashShortfall, defaultPayDate, money, scheduleState } from './flows.js';

// The payment run (payers): what's due, the warnings, schedule, done. Each
// payment is scheduled through the existing invoice action (POST
// /api/invoices/:id/actions/schedule_payment): the server checks the role, the
// calendar, the verified bank details, segregation of duties and the status
// (compare-and-set), and writes the audit entry. Problems are never hidden.
const STEPS = [
  { key: 'due', title: 'What’s due', hint: 'Approved invoices, overdue first' },
  { key: 'warnings', title: 'Check the warnings', hint: 'Bank details, supplier queries, cash' },
  { key: 'schedule', title: 'Schedule', hint: 'Choose the invoices, the method and the date' },
  { key: 'done', title: 'Done', hint: 'What was scheduled, and when it runs' },
];

const TO_SCHEDULE = ['approved', 'payment_failed'];
const todayIso = () => new Date().toISOString().slice(0, 10);

export default function PaymentRunWizard({ route, go, user, onError, onExit }) {
  const [data, setData] = useState(null); // { rows, total, overdue, account, cal, methods, bankMethods }
  const [pick, setPick] = useState({}); // invoiceId -> { on, method, date }
  const [note, setNote] = useState('');
  const [results, setResults] = useState(null);
  const [changed, setChanged] = useState(null);
  const [sending, setSending] = useState(false);
  const step = route.step;
  const to = (n) => go({ screen: 'payments', step: n });
  const mayPay = hasRole(user, 'payer');

  const load = useCallback(async () => {
    const [list, suppliers, account] = await Promise.all([api.invoices({ filter: 'pay', limit: 100 }), api.suppliers(), api.simAccount().catch(() => null)]);
    const waiting = list.items.filter((i) => TO_SCHEDULE.includes(i.status));
    const details = await Promise.all(waiting.map((i) => api.invoice(i._id)));
    const disputes = await Promise.all(waiting.map((i) => api.disputes(i._id).catch(() => ({ items: [] }))));
    const now = Date.now();
    const items = details.map((d, k) => {
      const inv = d.invoice;
      const supplier = suppliers.items.find((s) => s.abn && s.abn === (inv.supplier?.abn || inv.extracted?.abn)) || null;
      const open = (disputes[k].items || []).some((q) => ['draft', 'sending', 'sent'].includes(q.status));
      const can = scheduleState((d.actions || []).find((a) => a.id === 'schedule_payment'));
      return {
        id: inv._id,
        invoiceNumber: inv.extracted?.invoiceNumber,
        supplier: inv.extracted?.vendorName,
        amount: inv.approval?.amount ?? inv.extracted?.total,
        currency: inv.extracted?.currency || 'AUD',
        dueDate: inv.due?.date || inv.extracted?.dueDate || null,
        status: inv.status,
        allowed: can.allowed,
        reason: can.reason,
        warnings: paymentWarnings({ supplier, openQuery: open, now, agentReason: inv.automation?.scheduleProblem?.reason || null }),
        verifiedMethods: supplier?.beneficiary?.methods || [],
        abn: supplier?.abn || null,
        canPropose: Boolean(supplier && !supplier.pending),
      };
    });
    const d0 = details[0] || {};
    const cal = d0.paymentCalendar || (await api.paymentCalendar().catch(() => null));
    const listed = dueList(items, todayIso());
    setData({ ...listed, account, cal, methods: d0.paymentMethods || ['EFT', 'BPAY', 'Card', 'Cheque', 'Other'], bankMethods: d0.bankMethods || ['EFT', 'BPAY', 'Card'] });
    setPick((p) => {
      const next = {};
      for (const r of listed.rows)
        next[r.id] = p[r.id] || {
          on: r.allowed,
          method: r.verifiedMethods.includes('EFT') ? 'EFT' : r.verifiedMethods[0] || 'Cheque',
          date: defaultPayDate(r.dueDate, cal?.nextSlot),
        };
      return next;
    });
  }, []);

  useEffect(() => {
    load().catch((err) => onError(err.message));
  }, [load, onError]);

  if (!data) return <p className="hint">Loading what’s due…</p>;
  const chosen = data.rows.filter((r) => pick[r.id]?.on && r.allowed);
  const bankTotal = chosen.filter((r) => data.bankMethods.includes(pick[r.id].method)).reduce((s, r) => s + (Number.isFinite(r.amount) ? r.amount : 0), 0);
  const short = cashShortfall(bankTotal, data.account);

  const schedule = async () => {
    setSending(true);
    setChanged(null);
    const out = [];
    for (const r of chosen) {
      const p = pick[r.id];
      const body = { method: p.method, scheduledFor: p.date, note: note.trim() };
      if (data.bankMethods.includes(p.method) && p.date === data.cal?.nextSlot?.date) body.scheduledTime = data.cal.nextSlot.time;
      try {
        await api.action(r.id, 'schedule_payment', body);
        out.push({ ...r, ok: true, method: p.method, date: p.date });
      } catch (err) {
        out.push({ ...r, ok: false, message: err.message, conflict: err.status === 409 });
      }
    }
    setSending(false);
    if (out.some((x) => x.conflict)) {
      // Something changed meanwhile: the latest first, the outcome of each, and nothing retried.
      setChanged(out.filter((x) => x.conflict).map((x) => `${x.invoiceNumber}: ${x.message}`));
      await load();
    }
    const queued = await api.payments('queued').catch(() => ({ items: [] }));
    setResults(out.map((x) => ({ ...x, payment: queued.items.find((p) => String(p.invoiceId) === String(x.id)) || null })));
    to(4);
  };

  const nav =
    step === 1
      ? { next: { label: 'Check the warnings', disabled: !data.rows.length, onClick: () => to(2) } }
      : step === 2
        ? { next: { label: mayPay ? 'Choose what to schedule' : 'Back to the dashboard', onClick: () => (mayPay ? to(3) : onExit()) }, back: { onClick: () => to(1) } }
        : step === 3
          ? {
              next: { label: `Schedule ${chosen.length} payment${chosen.length === 1 ? '' : 's'}`, disabled: !chosen.length || sending, onClick: schedule },
              back: { onClick: () => to(2) },
            }
          : { next: { label: 'See scheduled payments', onClick: () => go({ screen: 'scheduled' }) }, back: { hidden: true } };

  return (
    <Wizard title="Prepare the payment run" steps={STEPS} step={Math.min(step, 4)} onExit={onExit} busy={sending} {...nav}>
      {step === 1 && (
        <div className="flow">
          {data.rows.length ? (
            <>
              <p className="flow-lead">
                {data.rows.length} approved invoice{data.rows.length === 1 ? '' : 's'} to pay, {money(data.total)} in all
                {data.overdue ? `; ${data.overdue} already overdue` : ''}.
              </p>
              <table className="cc-table flow-table">
                <thead>
                  <tr>
                    <th scope="col">Invoice</th>
                    <th scope="col">Supplier</th>
                    <th scope="col">Due</th>
                    <th scope="col" className="cc-num">
                      Amount
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((r) => (
                    <tr key={r.id}>
                      <td className="cc-strong">{r.invoiceNumber}</td>
                      <td>{r.supplier}</td>
                      <td>
                        {r.dueDate ? day(r.dueDate) : 'No due date'}
                        {r.overdue && <span className="cc-chip cc-chip-suspicious flow-chip">Overdue</span>}
                      </td>
                      <td className="cc-num">{money(r.amount, r.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : (
            <p className="flow-lead" role="status">
              Nothing to schedule: no approved invoice is waiting for its payment.
            </p>
          )}
          <p className="hint">
            The simulated account: {data.account ? `${money(data.account.available ?? data.account.balance)} available` : 'not opened yet'}. Simulated: no money moves.
          </p>
        </div>
      )}

      {step === 2 && (
        <div className="flow">
          {data.rows.map((r) => (
            <section key={r.id} className="flow-item">
              <h3>
                {r.invoiceNumber} · {r.supplier} · {money(r.amount, r.currency)}
              </h3>
              {r.warnings.length || r.reason ? (
                <ul className="review-problems flow-problems">
                  {r.reason && <li>{r.reason}</li>}
                  {r.warnings.map((w) => (
                    <li key={w.id}>{w.text}</li>
                  ))}
                  {chequeWarning(r, pick[r.id]?.method) && <li className="cheque-warning">{chequeWarning(r, pick[r.id]?.method).text}</li>}
                </ul>
              ) : (
                <p className="review-ok">Nothing to warn about.</p>
              )}
              {r.warnings.some((w) => w.id === 'unverified' || w.id === 'no_supplier') && hasRole(user, 'payer', 'admin') && (
                <>
                  <p className="hint">You can pay it by Cheque or Other, or propose the supplier’s bank details (a second person approves them).</p>
                  {r.abn && r.canPropose && (
                    <button type="button" className="cc-btn" onClick={() => go({ screen: 'propose-bank', abn: r.abn })}>
                      Propose bank details for {r.supplier}
                    </button>
                  )}
                </>
              )}
            </section>
          ))}
          {short !== null && (
            <p className="review-problems flow-problems" role="alert">
              Cash shortfall: the bank payments chosen come to {money(bankTotal)}, {money(short)} more than the simulated account holds.
            </p>
          )}
          {!mayPay && <p className="hint">Only a payer schedules payments.</p>}
        </div>
      )}

      {step === 3 && (
        <div className="flow">
          {changed && (
            <p className="banner" role="alert">
              Something changed meanwhile; here’s the latest. {changed.join(' ')}
            </p>
          )}
          <ul className="flow-picks">
            {data.rows.map((r) => {
              const p = pick[r.id] || {};
              const set = (patch) => setPick((all) => ({ ...all, [r.id]: { ...all[r.id], ...patch } }));
              return (
                <li key={r.id} className={`flow-pick${r.allowed ? '' : ' flow-pick-off'}`}>
                  <label className="flow-check">
                    <input type="checkbox" checked={Boolean(p.on && r.allowed)} disabled={!r.allowed} onChange={(e) => set({ on: e.target.checked })} />
                    <span>
                      <strong>{r.invoiceNumber}</strong> {r.supplier}, {money(r.amount, r.currency)}
                      {!r.allowed && <span className="hint"> Can’t be scheduled now{r.reason ? `: ${r.reason}` : ''}.</span>}
                    </span>
                  </label>
                  {r.allowed && (
                    <div className="flow-fields">
                      <label>
                        <span className="field-label">Method</span>
                        <select value={p.method} onChange={(e) => set({ method: e.target.value })}>
                          {data.methods.map((m) => (
                            <option key={m}>{m}</option>
                          ))}
                        </select>
                      </label>
                      <label>
                        <span className="field-label">Pay on</span>
                        <input type="date" value={p.date || ''} onChange={(e) => set({ date: e.target.value })} />
                      </label>
                    </div>
                  )}
                  {r.allowed && chequeWarning(r, p.method) && (
                    <p className="review-problems flow-problems cheque-warning" role="note">
                      {chequeWarning(r, p.method).text}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
          <label className="field-label" htmlFor="run-note">
            Note for the record (optional)
          </label>
          <input id="run-note" type="text" value={note} onChange={(e) => setNote(e.target.value)} />
          <p className="hint">
            The date starts at the due date, or the next date a payment can go. Bank payments run on business days before the {data.cal?.cutoff || '15:00'} cut-off (
            {data.cal?.timeZone || 'local time'}).
          </p>
        </div>
      )}

      {step >= 4 && (
        <div className="flow" role="status">
          {results?.length ? (
            <ul className="cc-list flow-results">
              {results.map((x) => (
                <li key={x.id} className={x.ok ? 'flow-ok' : 'flow-bad'}>
                  <span>
                    <strong>{x.invoiceNumber}</strong> {x.supplier}
                    <br />
                    <span className="cc-muted">
                      {x.ok
                        ? `${x.method}, ${x.payment?.scheduledAt ? `runs ${zoned(x.payment.scheduledAt, x.payment.timeZone || data.cal?.timeZone)}` : `on ${day(x.date)}`}`
                        : `Not scheduled: ${x.message}`}
                    </span>
                    {x.ok && chequeWarning(x, x.method) && (
                      <>
                        <br />
                        <span className="cheque-warning">{chequeWarning(x, x.method).text}</span>
                      </>
                    )}
                  </span>
                  <span className="cc-list-right">{money(x.amount, x.currency)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p>Nothing was scheduled.</p>
          )}
          <p className="hint">
            The simulated bank takes bank payments (EFT, BPAY, Card) on the scheduler’s next run after their time; Cheque and Other are recorded by hand once paid.
          </p>
        </div>
      )}
    </Wizard>
  );
}
