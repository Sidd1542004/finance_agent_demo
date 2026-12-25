import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Wizard } from './wizard.js';
import { stageRows, resultSentence, awaitsDecision } from './addInvoice.js';
import { canCheckMailbox, canImportAnyway, mailboxesToCheck, mailboxOutcome, outcomeLines, withImportedAnyway } from './mailbox.js';
import { money } from '../format.js';

// "Add an invoice": choose a sample or a file (or, for an administrator, check
// the mailbox), watch the agent's stages, read the result. Invoices are added
// through the existing endpoints (POST /api/invoices, reviewer role, CSRF; the
// mailbox through "Sync inbox now", administrators); nothing here decides anything.
const steps = (mailbox) => [
  { key: 'choose', title: 'Choose an invoice', hint: mailbox ? 'A file, pasted text, a sample, or the mailbox' : 'A file, pasted text or a sample' },
  { key: 'check', title: 'The agent checks it', hint: 'Its steps, as it records them' },
  { key: 'result', title: 'The result', hint: 'What it found, in one sentence' },
];
const REVEAL_MS = 350; // the recorded stages are shown one after another

function Stages({ rows }) {
  return (
    <ol className="simple-stages" aria-live="polite">
      {rows.map((r) => (
        <li key={r.stage} className={`simple-stage simple-stage-${r.state}`}>
          <span className="simple-stage-mark" aria-hidden="true">
            {r.state === 'done' ? '✓' : r.state === 'error' ? '!' : r.state === 'skipped' ? '–' : '…'}
          </span>
          {r.label}
          {r.state === 'error' ? ' (could not finish)' : r.state === 'skipped' ? ' (skipped)' : ''}
        </li>
      ))}
    </ol>
  );
}

const nameOf = (invoice) =>
  [invoice?.extracted?.invoiceNumber || 'Invoice', invoice?.extracted?.vendorName ? `from ${invoice.extracted.vendorName}` : null].filter(Boolean).join(' ');

export default function AddWizard({ route, go, user, onError, onExit, onReview }) {
  const [samples, setSamples] = useState(null);
  const [detail, setDetail] = useState(null);
  const [mail, setMail] = useState(null); // { outcome, details }: what the mailbox check found
  const [mailboxes, setMailboxes] = useState(null); // the mailboxes an administrator can check
  const [working, setWorking] = useState(false);
  const [checking, setChecking] = useState(false); // the mailbox check is running
  const [shown, setShown] = useState(0);
  const [forcing, setForcing] = useState(null); // the entry being imported anyway
  const [forceNote, setForceNote] = useState({}); // what the server said, by entry
  const fileRef = useRef(null);
  const [text, setText] = useState(''); // Or paste the invoice text
  const step = route.step;
  const mayCheck = canCheckMailbox(user);

  useEffect(() => {
    api
      .samples()
      .then(setSamples)
      .catch((err) => onError(err.message));
  }, [onError]);

  useEffect(() => {
    if (!mayCheck) return;
    api
      .mailboxes()
      .then((s) => setMailboxes(mailboxesToCheck(s)))
      .catch(() => setMailboxes([]));
  }, [mayCheck]);

  // After a reload on a later step: the invoice from the address, all stages shown.
  useEffect(() => {
    if (route.id && !detail && !working) {
      api
        .invoice(route.id)
        .then((d) => {
          setDetail(d);
          setShown(99);
        })
        .catch((err) => onError(err.message));
    }
  }, [route.id, detail, working, onError]);

  // Reveal the recorded stages one by one once the agent has finished.
  useEffect(() => {
    if ((!detail && !mail?.details?.length) || shown >= 6) return undefined;
    const t = setTimeout(() => setShown((n) => n + 1), REVEAL_MS);
    return () => clearTimeout(t);
  }, [detail, mail, shown]);

  const start = () => {
    setDetail(null);
    setMail(null);
    setShown(0);
    setWorking(true);
    go({ screen: 'add', step: 2 });
  };

  const add = async (call) => {
    start();
    try {
      const d = await call();
      setDetail(d);
      go({ screen: 'add', id: d.invoice._id, step: 2 }, { replace: true });
    } catch (err) {
      onError(err.message);
      go({ screen: 'add', step: 1 }, { replace: true });
    } finally {
      setWorking(false);
    }
  };

  // The existing Sync inbox now, for each mailbox; then the imported invoices as the agent left them.
  const checkMailbox = async () => {
    start();
    setChecking(true);
    try {
      const results = [];
      for (const box of mailboxes || []) {
        try {
          results.push({ label: box.label, data: await api.syncMailbox(box.provider) });
        } catch (err) {
          results.push({ label: box.label, error: err.message });
        }
      }
      const outcome = mailboxOutcome(results);
      const details = await Promise.all(outcome.imported.map((i) => api.invoice(i.invoiceId)));
      setMail({ outcome, details });
      // Nothing new to watch: straight to the result.
      if (!details.length) go({ screen: 'add', step: 3 }, { replace: true });
    } catch (err) {
      onError(err.message);
      go({ screen: 'add', step: 1 }, { replace: true });
    } finally {
      setWorking(false);
      setChecking(false);
    }
  };

  // Opened from the dashboard's "Check the mailbox": start the check once the mailboxes are known.
  const autoCheck = useRef(route.source === 'mailbox');
  useEffect(() => {
    if (!autoCheck.current || mailboxes === null || working || step !== 1) return;
    autoCheck.current = false;
    if (mailboxes.length) checkMailbox();
  });

  const invoice = detail?.invoice || null;
  const rows = stageRows(detail?.run?.steps || [], shown);
  // A person decides a Not an invoice attachment is an invoice after all: the server fetches it
  // from the mailbox again, creates the invoice and checks it, and records who asked.
  async function importAnyway(itemId) {
    if (!window.confirm('Import this attachment as an invoice? It is fetched from the mailbox again and checked like any other invoice. Your name is recorded.')) return;
    setForcing(itemId);
    try {
      const r = await api.importIngestionAnyway(itemId);
      const extra = r.item?.invoice?.id ? [await api.invoice(r.item.invoice.id)] : [];
      setMail((m) => ({ outcome: withImportedAnyway(m.outcome, r.item), details: [...m.details.filter((d) => d.invoice._id !== r.item?.invoice?.id), ...extra] }));
      if (r.note) setForceNote((n) => ({ ...n, [itemId]: r.note }));
    } catch (err) {
      setForceNote((n) => ({ ...n, [itemId]: err.message }));
    } finally {
      setForcing(null);
    }
  }

  const finished = (Boolean(detail) || Boolean(mail)) && shown >= 6;
  // Step 2 or 3 with nothing added and nothing running (a reload mid-way): start again.
  const effective = step > 1 && !detail && !mail && !working && !route.id ? 1 : step;
  const invoices = Object.fromEntries((mail?.details || []).map((d) => [d.invoice._id, d.invoice]));
  const again = () => {
    setMail(null);
    setDetail(null);
    go({ screen: 'add', step: 1 });
  };

  const nav =
    effective === 1
      ? { next: { hidden: true } }
      : effective === 2
        ? {
            next: {
              label: finished ? 'See the result' : 'Checking…',
              disabled: !finished,
              onClick: () => go(mail ? { screen: 'add', step: 3 } : { screen: 'add', id: invoice._id, step: 3 }),
            },
            back: { hidden: true },
          }
        : { next: { label: 'Add another', onClick: again }, back: { hidden: true } };

  return (
    <Wizard title="Add an invoice" steps={steps(mayCheck)} step={effective} onExit={onExit} busy={working} {...nav}>
      {effective === 1 && (
        <div className="simple-choose">
          <p>Pick a sample invoice, or choose a PDF, photo or text file. The agent reads it and checks it; it never approves or pays anything.</p>
          <div className="simple-file">
            <input ref={fileRef} type="file" accept=".pdf,.png,.jpg,.jpeg,.webp,.txt" aria-label="Invoice file" disabled={working} />
            <button className="btn btn-primary wizard-btn" disabled={working} onClick={() => fileRef.current?.files?.[0] && add(() => api.processFile(fileRef.current.files[0]))}>
              Add this file
            </button>
          </div>
          <section className="simple-paste" aria-labelledby="simple-paste-title">
            <h2 className="simple-section" id="simple-paste-title">
              Or paste the invoice text
            </h2>
            <label className="field-label" htmlFor="simple-paste-text">
              The invoice, as text (copied from an email or a document)
            </label>
            <textarea id="simple-paste-text" rows={5} maxLength={50000} value={text} disabled={working} onChange={(e) => setText(e.target.value)} />
            <button className="btn btn-outline wizard-btn" disabled={working || !text.trim()} onClick={() => add(() => api.processText(text.trim()))}>
              Add this text
            </button>
          </section>
          {mayCheck && (
            <section className="simple-mailbox" aria-labelledby="simple-mailbox-title">
              <h2 className="simple-section" id="simple-mailbox-title">
                Or the mailbox
              </h2>
              {mailboxes === null ? (
                <p className="hint">Looking for the mailbox…</p>
              ) : mailboxes.length ? (
                <>
                  <p className="hint">Imports the invoices that arrived by email in {mailboxes.map((m) => m.account || m.label).join(' and ')}, the same as Sync inbox now.</p>
                  <button className="btn btn-outline wizard-btn simple-mailbox-btn" disabled={working} onClick={checkMailbox}>
                    Check the mailbox now
                  </button>
                </>
              ) : (
                <p className="hint">No mailbox is connected. An administrator can connect one in Full view, on the Admin screen.</p>
              )}
            </section>
          )}
          <h2 className="simple-section">Or a sample</h2>
          {!samples ? (
            <p className="hint">Loading the samples…</p>
          ) : (
            <ul className="simple-samples">
              {samples.map((s) => (
                <li key={s.id}>
                  <button className="simple-sample" disabled={working} onClick={() => add(() => api.processSample(s.id))}>
                    <strong>{s.title}</strong>
                    <span>
                      {s.vendorName}, {money(s.total)}
                    </span>
                    <span className="hint">{s.hint}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {effective === 2 && !mail && (
        <div>
          <p>{checking ? 'Checking the mailbox for new invoices…' : finished ? 'The agent has finished. Its steps, as it recorded them:' : 'The agent is checking the invoice…'}</p>
          {!checking && <Stages rows={rows} />}
        </div>
      )}
      {effective === 2 && mail && (
        <div className="simple-mail-progress">
          <p>
            {mail.details.length === 1 ? 'One new invoice came in by email.' : `${mail.details.length} new invoices came in by email.`}{' '}
            {finished ? 'The agent has finished. Its steps, as it recorded them:' : 'The agent is checking them…'}
          </p>
          {mail.details.map((d) => (
            <div key={d.invoice._id} className="simple-mail-invoice">
              <h3>{nameOf(d.invoice)}</h3>
              <Stages rows={stageRows(d.run?.steps || [], shown)} />
            </div>
          ))}
        </div>
      )}
      {effective === 3 && !mail && invoice && (
        <div className="simple-result" role="status">
          <p className="simple-result-sentence">{resultSentence(invoice)}</p>
          {awaitsDecision(invoice) && (
            <button className="btn btn-primary wizard-btn" onClick={() => onReview(invoice._id)}>
              Review now
            </button>
          )}
        </div>
      )}
      {effective === 3 && mail && (
        <ul className="simple-mail-result" role="status" aria-label="What the mailbox check found">
          {outcomeLines(mail.outcome, invoices).map((line, i) => (
            <li key={`${line.kind}-${i}`} className={`simple-mail-line simple-mail-${line.kind}`}>
              <p>{line.text}</p>
              {line.kind === 'not_invoice' && line.itemId && canImportAnyway(user) && (
                <button className="btn btn-outline wizard-btn" disabled={Boolean(forcing)} onClick={() => importAnyway(line.itemId)}>
                  {forcing === line.itemId ? 'Importing…' : 'Import as invoice anyway'}
                </button>
              )}
              {line.itemId && forceNote[line.itemId] && <p className="hint">{forceNote[line.itemId]}</p>}
              {line.kind === 'imported' && awaitsDecision(invoices[line.invoiceId]) && (
                <button className="btn btn-primary wizard-btn" onClick={() => onReview(line.invoiceId)}>
                  Review {invoices[line.invoiceId]?.extracted?.invoiceNumber || 'it'} now
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Wizard>
  );
}
