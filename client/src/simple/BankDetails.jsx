import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { abn as fmtAbn, when, hasRole } from '../format.js';
import { bankDetailRows } from '../bankDetails.js';
import { Wizard } from './wizard.js';
import { bankChangeRights } from './flows.js';

// Suppliers' bank details in Simple mode (SIMULATED details only): the list,
// the check of a change waiting for approval, and proposing new details. All
// through the existing endpoints: the proposer can't approve their own change,
// a reveal needs a reason and is audited, and payments stay blocked until a
// change is decided.

const STATE = {
  verified: { label: 'Verified', tone: 'ready' },
  change_pending: { label: 'Change waiting for approval', tone: 'check' },
  unverified: { label: 'Not verified', tone: 'suspicious' },
};

function Rows({ details }) {
  const rows = bankDetailRows(details);
  if (!rows.length) return <p className="cc-muted">None on file.</p>;
  return (
    <dl className="flow-dl">
      {rows.map((r) => (
        <div key={r.label}>
          <dt>{r.label}</dt>
          <dd>{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}

// Every role sees the list (GET /api/suppliers); the server hides bank details from
// reviewers, who only read it. Payers and administrators propose details for any
// supplier; the proposer can withdraw, an approver or administrator decides.
export function SuppliersPage({ user, onError, onExit, go }) {
  const [items, setItems] = useState(null);
  const [search, setSearch] = useState('');
  const readOnly = !hasRole(user, 'payer', 'approver', 'admin');
  useEffect(() => {
    api
      .suppliers()
      .then((r) => setItems(r.items))
      .catch((err) => onError(err.message));
  }, [onError]);
  if (!items) return <p className="hint">Loading the suppliers…</p>;
  return (
    <div className="flow-page">
      <button type="button" className="link wizard-exit" onClick={onExit}>
        ← Back to my tasks
      </button>
      <h1>Suppliers</h1>
      <p className="hint">
        {readOnly
          ? 'The suppliers on file and whether their bank details are verified. Bank details are not shown to reviewers.'
          : 'Bank details here are simulated. A change proposed by one person is approved by another before anyone can be paid.'}
      </p>
      <section className="cc-card">
        <label className="browse-filters">
          <span className="field-label">Search by name or ABN</span>
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        <ul className="cc-list flow-list">
          {items
            .filter((s) => {
              const q = search.trim().toLowerCase().replace(/\s+/g, '');
              return (
                !q ||
                String(s.name || '')
                  .toLowerCase()
                  .replace(/\s+/g, '')
                  .includes(q) ||
                String(s.abn).includes(q)
              );
            })
            .map((s) => {
              const rights = bankChangeRights(s, user);
              const st = STATE[s.state] || STATE.unverified;
              return (
                <li key={s.abn}>
                  <span>
                    <strong>{s.name}</strong>
                    <br />
                    <span className="cc-muted">ABN {fmtAbn(s.abn)}</span> <span className={`cc-chip cc-chip-${st.tone}`}>{st.label}</span>
                  </span>
                  <span className="cc-list-right">
                    {s.pending && !readOnly && (
                      <button type="button" className="cc-btn cc-btn-small cc-btn-primary" onClick={() => go({ screen: 'bank-change', abn: s.abn })}>
                        {rights.canApprove ? 'Check the change' : rights.mine ? 'See or withdraw my proposal' : 'See the change'}
                      </button>
                    )}
                    {rights.canPropose && (
                      <button type="button" className="cc-btn cc-btn-small" onClick={() => go({ screen: 'propose-bank', abn: s.abn })}>
                        Propose new bank details
                      </button>
                    )}
                  </span>
                </li>
              );
            })}
        </ul>
      </section>
    </div>
  );
}

const CHECK_STEPS = [
  { key: 'what', title: 'What changed', hint: 'Old and new details, who proposed it' },
  { key: 'verify', title: 'Verify', hint: 'See the full details, with a reason' },
  { key: 'decide', title: 'Approve or reject', hint: 'With a note' },
  { key: 'done', title: 'Done', hint: 'What happens next' },
];

export function BankChangeWizard({ route, go, user, onError, onExit }) {
  const [supplier, setSupplier] = useState(null);
  const [revealed, setRevealed] = useState(null);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [outcome, setOutcome] = useState(null);
  const [changed, setChanged] = useState(null);
  const [busy, setBusy] = useState(false);
  const step = route.step;
  const to = (n) => go({ screen: 'bank-change', abn: route.abn, step: n });

  const load = useCallback(async () => {
    const r = await api.suppliers();
    setSupplier(r.items.find((s) => s.abn === route.abn) || false);
  }, [route.abn]);
  useEffect(() => {
    load().catch((err) => onError(err.message));
  }, [load, onError]);

  if (supplier === null) return <p className="hint">Loading the change…</p>;
  if (!supplier) return <p className="hint">That supplier is not on file.</p>;
  const rights = bankChangeRights(supplier, user);
  const p = rights.pending || outcome?.pending;

  const reveal = async () => {
    setBusy(true);
    try {
      const r = await api.revealBankDetails(supplier.abn, 'pending', reason.trim());
      setRevealed(r.details);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const decide = async (approve) => {
    setBusy(true);
    try {
      if (approve) await api.approveBankDetails(p.id, note.trim());
      else await api.rejectBankDetails(p.id, note.trim());
      setOutcome({ approve, pending: p, by: user.name });
      setRevealed(null);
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

  if (!p && step < 4)
    return (
      <div className="flow-page">
        <button type="button" className="link wizard-exit" onClick={onExit}>
          ← Back to my tasks
        </button>
        <h1>{supplier.name}</h1>
        {changed && (
          <p className="banner" role="alert">
            This change was decided meanwhile; here’s the latest. {changed}
          </p>
        )}
        <p>No change to {supplier.name}’s bank details is waiting for approval.</p>
      </div>
    );

  const nav =
    step === 1
      ? { next: { label: rights.canApprove ? 'Verify the details' : 'Decide', onClick: () => to(rights.canApprove ? 2 : 3) } }
      : step === 2
        ? { next: { label: 'Approve or reject', onClick: () => to(3) }, back: { onClick: () => to(1) } }
        : step === 3
          ? { next: { hidden: true }, back: { onClick: () => to(rights.canApprove ? 2 : 1) } }
          : { next: { label: 'Back to suppliers', onClick: () => go({ screen: 'suppliers' }) }, back: { hidden: true } };

  return (
    <Wizard title={`Bank details: ${supplier.name}`} steps={CHECK_STEPS} step={Math.min(step, 4)} onExit={onExit} busy={busy} {...nav}>
      {step === 1 && (
        <div className="flow">
          {changed && (
            <p className="banner" role="alert">
              This change was decided meanwhile; here’s the latest. {changed}
            </p>
          )}
          <p className="review-problems flow-problems">
            Payments by bank to {supplier.name} are blocked until this change is decided. Never approve it only because an email or the AI asked: check it with the supplier on a
            number already on file.
          </p>
          <div className="flow-compare">
            <section>
              <h3>{supplier.state === 'unverified' && !supplier.beneficiary?.accountName ? 'Now' : 'Now (verified)'}</h3>
              <Rows details={supplier.beneficiary} />
            </section>
            <section>
              <h3>Proposed</h3>
              <Rows details={p.details} />
            </section>
          </div>
          <dl className="flow-dl">
            <div>
              <dt>Proposed by</dt>
              <dd>
                {p.proposedBy}, {when(p.proposedAt)}
              </dd>
            </div>
            <div>
              <dt>Where it came from</dt>
              <dd>{p.reason}</dd>
            </div>
          </dl>
          {rights.mine && <p className="hint">You proposed this change, so someone else must approve it. You can withdraw it.</p>}
          {!rights.canApprove && !rights.mine && <p className="hint">An approver or administrator, other than the person who proposed it, decides this change.</p>}
        </div>
      )}

      {step === 2 && (
        <div className="flow">
          {rights.canReveal ? (
            revealed ? (
              <>
                <Rows details={revealed} />
                <p className="hint">Shown in full for you only. The reveal is in the audit log.</p>
              </>
            ) : (
              <>
                <label className="field-label" htmlFor="reveal-reason">
                  Why you need to see the full details (recorded in the audit log)
                </label>
                <input id="reveal-reason" type="text" value={reason} onChange={(e) => setReason(e.target.value)} />
                <button type="button" className="cc-btn" disabled={busy || !reason.trim()} onClick={reveal}>
                  Show the full details
                </button>
              </>
            )
          ) : (
            <p>Only an approver or administrator can see the full details.</p>
          )}
        </div>
      )}

      {step === 3 && (
        <div className="flow">
          <label className="field-label" htmlFor="bank-note">
            Note {rights.canApprove ? '(required to reject)' : rights.mine ? '(required to withdraw)' : ''}
          </label>
          <input id="bank-note" type="text" value={note} onChange={(e) => setNote(e.target.value)} />
          <div className="flow-buttons">
            {rights.canApprove && (
              <button type="button" className="cc-btn cc-btn-primary" disabled={busy} onClick={() => decide(true)}>
                Approve the new details
              </button>
            )}
            {rights.canReject && (
              <button type="button" className="cc-btn" disabled={busy || !note.trim()} onClick={() => decide(false)}>
                {rights.mine ? 'Withdraw my proposal' : 'Reject'}
              </button>
            )}
          </div>
          {!rights.canApprove && !rights.canReject && <p>You can’t decide this change.</p>}
        </div>
      )}

      {step >= 4 && outcome && (
        <div className="flow" role="status">
          <p className="review-sentence">
            {outcome.approve ? `Approved by ${outcome.by}: ${supplier.name} can be paid to the new details.` : `Rejected by ${outcome.by}: the details on file stay as they were.`}
          </p>
          <p className="hint">The decision is in the audit log.</p>
        </div>
      )}
    </Wizard>
  );
}

const PROPOSE_STEPS = [
  { key: 'details', title: 'The new details', hint: 'Simulated details only' },
  { key: 'source', title: 'Where they came from', hint: 'And how you confirmed them' },
  { key: 'done', title: 'Submitted', hint: 'A second person approves them' },
];
const EMPTY = { accountName: '', bsb: '', accountNumber: '', billerCode: '', crn: '', cardToken: '', reason: '' };
const FIELDS = [
  ['accountName', 'Account name'],
  ['bsb', 'BSB (999-xxx)'],
  ['accountNumber', 'Account number'],
  ['billerCode', 'BPAY biller code (optional)'],
  ['crn', 'BPAY reference, CRN (optional)'],
  ['cardToken', 'Simulated card token (optional)'],
];

export function ProposeBankWizard({ route, go, user, onError, onExit }) {
  const [supplier, setSupplier] = useState(null);
  const [form, setForm] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const step = route.step;
  const to = (n) => go({ screen: 'propose-bank', abn: route.abn, step: n });
  useEffect(() => {
    api
      .suppliers()
      .then((r) => setSupplier(r.items.find((s) => s.abn === route.abn) || false))
      .catch((err) => onError(err.message));
  }, [route.abn, onError]);
  if (supplier === null) return <p className="hint">Loading…</p>;
  if (!supplier) return <p className="hint">That supplier is not on file.</p>;
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const may = hasRole(user, 'payer', 'admin');
  const submit = async () => {
    setBusy(true);
    try {
      await api.proposeBankDetails(supplier.abn, form);
      setForm(EMPTY);
      to(3);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const nav =
    step === 1
      ? { next: { label: 'Where they came from', disabled: !may || !form.accountName.trim(), onClick: () => to(2) } }
      : step === 2
        ? { next: { label: busy ? 'Submitting…' : 'Submit for approval', disabled: busy || !form.reason.trim(), onClick: submit }, back: { onClick: () => to(1) } }
        : { next: { label: 'Back to my tasks', onClick: onExit }, back: { hidden: true } };
  return (
    <Wizard title={`Propose bank details: ${supplier.name}`} steps={PROPOSE_STEPS} step={Math.min(step, 3)} onExit={onExit} busy={busy} {...nav}>
      {step === 1 && (
        <div className="flow">
          {!may && <p className="review-problems flow-problems">Only a payer or administrator proposes bank details.</p>}
          {supplier.pending && <p className="review-problems flow-problems">A change is already waiting for approval: it must be decided first.</p>}
          <p className="hint">Simulated details only: BSBs start with 999, cards are tokens like SIMCARD-1234.</p>
          <div className="flow-fields flow-fields-grid">
            {FIELDS.map(([k, label]) => (
              <label key={k}>
                <span className="field-label">{label}</span>
                <input type="text" value={form[k]} onChange={set(k)} autoComplete="off" />
              </label>
            ))}
          </div>
        </div>
      )}
      {step === 2 && (
        <div className="flow">
          <label className="field-label" htmlFor="b-reason">
            Where these details came from, and how they were confirmed (required)
          </label>
          <textarea id="b-reason" rows={3} value={form.reason} onChange={set('reason')} />
        </div>
      )}
      {step >= 3 && (
        <div className="flow" role="status">
          <p className="review-sentence">Submitted. An approver or administrator other than you approves the new details before anyone can be paid.</p>
        </div>
      )}
    </Wizard>
  );
}
