import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { Wizard } from './wizard.js';
import { statusSentence, RERUN_UNREAD } from './plain.js';
import { InvoiceFindings } from './InvoiceFindings.jsx';
import { decideOptions, suggestedNote, noteReady, isConflict, remainingAfter, nextInQueue } from './review.js';
import { Disputes, EditFields, editableFrom } from '../views/Invoices.jsx';
import { moreActions } from './flows.js';
import { useRereadRefresh } from './agentDone.js';

// "Review an invoice": what the agent found, decide, add a note, done. Every
// decision goes through the existing actions endpoint (POST
// /api/invoices/:id/actions/:action): the server checks the role, CSRF, the
// status (compare-and-set) and the note, and records it in the audit log.
const STEPS = [
  { key: 'found', title: 'What the agent found', hint: 'The problems, the documents and the quantities' },
  { key: 'decide', title: 'Decide', hint: 'Choose what happens to this invoice' },
  { key: 'note', title: 'Add a note', hint: 'Say why, for the record' },
  { key: 'done', title: 'Done', hint: 'What is left for you' },
];

export default function ReviewWizard({ route, go, user, onError, onExit, onOpenFull }) {
  const id = route.id;
  const [detail, setDetail] = useState(null);
  const [state, setState] = useState(null);
  const [choice, setChoice] = useState(null);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [changed, setChanged] = useState(null); // the server's message after a 409
  const [remaining, setRemaining] = useState(null);
  const [queue, setQueue] = useState([]); // this person's invoices to decide, in order (for "Skip")
  const [history, setHistory] = useState([]); // the invoice's audit trail
  const [fields, setFields] = useState({}); // Edit fields
  const [poNumber, setPoNumber] = useState(''); // Link a purchase order
  useEffect(() => {
    api
      .myTasks()
      .then((t) => setQueue(t?.tasks?.invoices?.ids || []))
      .catch(() => setQueue([]));
  }, []);

  const load = useCallback(
    () =>
      Promise.all([api.invoice(id), api.invoiceState(id), api.audit({ subjectId: id, limit: 100 }).catch(() => ({ items: [] }))])
        .then(([d, s, h]) => {
          setDetail(d);
          setState(s);
          setHistory(h.items || []);
        })
        .catch((err) => onError(err.message)),
    [id, onError],
  );
  useEffect(() => {
    setDetail(null);
    setState(null);
    setChoice(null);
    setChanged(null);
    load();
  }, [load]);

  // Not while a decision is being written or confirmed: only on the first step.
  useRereadRefresh(route.step === 1 ? detail?.invoice : null, load);

  const step = route.step;
  const options = detail ? decideOptions(detail, user) : [];
  // More actions, so nothing needs the full invoice screen: the ones the server allows this person now.
  const more = detail
    ? moreActions(detail)
        .filter((a) => !options.some((o) => o.id === a.id))
        .map((a) => ({ ...a, kind: 'more' }))
    : [];
  const option = [...options, ...more].find((o) => o.id === choice) || null;
  const to = (n) => go({ screen: 'review', id, step: n });

  // Coming back to "Decide" or later without a choice (a reload): start at step 1.
  useEffect(() => {
    if (detail && step >= 3 && step < 4 && !option) go({ screen: 'review', id, step: 1 }, { replace: true });
  }, [detail, step, option, id, go]);

  const submit = async () => {
    setSending(true);
    try {
      const body = { note: note.trim() };
      if (option.id === 'edit_fields') body.fields = fields;
      if (option.id === 'link_po') body.poNumber = poNumber;
      await api.action(id, option.id, body);
      const t = await api.myTasks().catch(() => null);
      setRemaining(remainingAfter(t?.tasks?.invoices?.ids, id));
      await load();
      to(4);
    } catch (err) {
      if (isConflict(err)) {
        // The latest first, then back to step 1 showing it (never the old state).
        await load();
        setChanged(err.message);
        setChoice(null);
        go({ screen: 'review', id, step: 1 }, { replace: true });
      } else onError(err.message);
    } finally {
      setSending(false);
    }
  };

  if (!detail || !state) return <p className="hint">Loading the invoice…</p>;
  const inv = detail.invoice;
  const e = inv.extracted || {};
  const title = `Review ${e.invoiceNumber || 'invoice'}${e.vendorName ? ` from ${e.vendorName}` : ''}`;

  let nav;
  if (step === 1) nav = { next: { label: 'Decide', onClick: () => to(2) } };
  else if (step === 2)
    nav =
      option?.kind === 'ask'
        ? { next: { label: 'Back to my tasks', onClick: onExit }, back: { onClick: () => to(1) } }
        : { next: { label: 'Add a note', disabled: !option, onClick: () => to(3) }, back: { onClick: () => to(1) } };
  else if (step === 3)
    nav = {
      next: {
        label: option ? `Confirm: ${option.label}` : 'Confirm',
        disabled: !option || !noteReady(option, note) || sending || (option.id === 'link_po' && !poNumber),
        onClick: submit,
      },
      back: { onClick: () => to(2) },
    };
  else
    nav = {
      next: remaining?.length ? { label: 'Next invoice', onClick: () => go({ screen: 'review', id: remaining[0], step: 1 }) } : { label: 'Back to my tasks', onClick: onExit },
      back: { hidden: true },
    };

  return (
    <Wizard title={title} steps={STEPS} step={Math.min(step, 4)} onExit={onExit} busy={sending} {...nav}>
      {step === 1 && (
        <div className="review-found">
          {nextInQueue(queue, id) && (
            <button className="link review-full" onClick={() => go({ screen: 'review', id: nextInQueue(queue, id), step: 1 })}>
              Skip: next invoice ({remainingAfter(queue, id).length} more waiting)
            </button>
          )}
          {changed && (
            <p className="banner" role="alert">
              This invoice changed; here’s the latest. {changed}
            </p>
          )}
          <InvoiceFindings detail={detail} state={state} history={history} unreadHint={`Choose Decide, then “${RERUN_UNREAD.label}”.`} />
        </div>
      )}

      {step === 2 && (
        <div className="review-decide">
          {options.length === 0 ? (
            <p>There is nothing for you to decide on this invoice in Simple mode.</p>
          ) : (
            <div className="review-options" role="radiogroup" aria-label="Your decision">
              {options.map((o) => (
                <label key={o.id} className={`review-option${choice === o.id ? ' review-option-on' : ''}`}>
                  <input
                    type="radio"
                    name="decision"
                    value={o.id}
                    checked={choice === o.id}
                    onChange={() => {
                      setChoice(o.id);
                      setNote(suggestedNote(o.id));
                    }}
                  />
                  <span>
                    <strong>{o.label}</strong>
                    <span className="hint">{o.help}</span>
                  </span>
                </label>
              ))}
            </div>
          )}
          {option?.kind === 'ask' && <Disputes invoiceId={inv._id} user={user} onError={onError} />}
          {more.length > 0 && (
            <fieldset className="review-more">
              <legend>More actions</legend>
              <div className="review-options" role="radiogroup" aria-label="More actions">
                {more.map((o) => (
                  <label key={o.id} className={`review-option${choice === o.id ? ' review-option-on' : ''}`}>
                    <input
                      type="radio"
                      name="decision"
                      value={o.id}
                      checked={choice === o.id}
                      onChange={() => {
                        setChoice(o.id);
                        setNote('');
                        if (o.id === 'edit_fields') setFields(editableFrom(e));
                        if (o.id === 'link_po') setPoNumber(inv.match?.suggestions?.[0]?.poNumber || detail.linkablePos?.[0]?.poNumber || '');
                      }}
                    />
                    <span>
                      <strong>{o.label}</strong>
                      <span className="hint">
                        {o.help}
                        {o.noteRequired ? ' A note is required.' : ''}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {onOpenFull ? (
            <button className="link review-full" onClick={() => onOpenFull({ tab: 'invoices', invoiceId: inv._id })}>
              Something else? Open the full invoice screen
            </button>
          ) : (
            <button className="link review-full" onClick={() => go({ screen: 'invoice', id: inv._id })}>
              Something else? Open the invoice page
            </button>
          )}
        </div>
      )}

      {step === 3 && option && (
        <div className="review-note">
          {option.id === 'edit_fields' && <EditFields fields={fields} setFields={setFields} />}
          {option.id === 'link_po' && (
            <>
              <label className="field-label" htmlFor="review-po">
                Purchase order
              </label>
              <select id="review-po" value={poNumber} onChange={(ev) => setPoNumber(ev.target.value)}>
                {[...(inv.match?.suggestions || []).map((x) => x.poNumber), ...(detail.linkablePos || []).map((x) => x.poNumber)]
                  .filter((v, i, a) => v && a.indexOf(v) === i)
                  .map((po) => (
                    <option key={po}>{po}</option>
                  ))}
              </select>
            </>
          )}
          <label className="field-label" htmlFor="review-note">
            Note for the record{option.noteRequired ? ' (required)' : ' (optional)'}
          </label>
          <textarea id="review-note" rows={4} value={note} maxLength={1000} onChange={(ev) => setNote(ev.target.value)} />
          <p className="hint">
            You are about to: <strong>{option.label}</strong>. {option.help}
          </p>
        </div>
      )}

      {step >= 4 && (
        <div className="review-done" role="status">
          <p className="review-sentence">
            Done. {e.invoiceNumber || 'The invoice'}: {statusSentence(inv.status)}
          </p>
          <p>
            {remaining === null
              ? ''
              : remaining.length
                ? `${remaining.length} more ${remaining.length === 1 ? 'invoice is' : 'invoices are'} waiting for you.`
                : 'That was the last one waiting for you.'}
          </p>
        </div>
      )}
    </Wizard>
  );
}
