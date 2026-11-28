import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Wizard } from './wizard.js';
import { stageRows, resultSentence, awaitsDecision } from './addInvoice.js';
import { money } from '../format.js';

// "Add an invoice": choose a sample or a file, watch the agent's stages, read
// the result. The invoice is added through the existing endpoint (POST
// /api/invoices, reviewer role, CSRF); nothing here decides anything.
const STEPS = [
  { key: 'choose', title: 'Choose an invoice', hint: 'Upload a file or pick a sample' },
  { key: 'check', title: 'The agent checks it', hint: 'Its steps, as it records them' },
  { key: 'result', title: 'The result', hint: 'What it found, in one sentence' },
];
const REVEAL_MS = 350; // the recorded stages are shown one after another

export default function AddWizard({ route, go, onError, onExit, onReview }) {
  const [samples, setSamples] = useState(null);
  const [detail, setDetail] = useState(null);
  const [working, setWorking] = useState(false);
  const [shown, setShown] = useState(0);
  const fileRef = useRef(null);
  const step = route.step;

  useEffect(() => {
    api
      .samples()
      .then(setSamples)
      .catch((err) => onError(err.message));
  }, [onError]);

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
    if (!detail || shown >= 6) return undefined;
    const t = setTimeout(() => setShown((n) => n + 1), REVEAL_MS);
    return () => clearTimeout(t);
  }, [detail, shown]);

  const add = async (call) => {
    setDetail(null);
    setShown(0);
    setWorking(true);
    go({ screen: 'add', step: 2 });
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

  const invoice = detail?.invoice || null;
  const rows = stageRows(detail?.run?.steps || [], shown);
  const finished = Boolean(detail) && shown >= 6;
  // Step 2 or 3 with nothing added and nothing running (a reload mid-way): start again.
  const effective = step > 1 && !detail && !working && !route.id ? 1 : step;

  const nav =
    effective === 1
      ? { next: { hidden: true } }
      : effective === 2
        ? {
            next: { label: finished ? 'See the result' : 'Checking…', disabled: !finished, onClick: () => go({ screen: 'add', id: invoice._id, step: 3 }) },
            back: { hidden: true },
          }
        : { next: { label: 'Add another', onClick: () => go({ screen: 'add', step: 1 }) }, back: { hidden: true } };

  return (
    <Wizard title="Add an invoice" steps={STEPS} step={effective} onExit={onExit} busy={working} {...nav}>
      {effective === 1 && (
        <div className="simple-choose">
          <p>Pick a sample invoice, or choose a PDF, photo or text file. The agent reads it and checks it; it never approves or pays anything.</p>
          <div className="simple-file">
            <input ref={fileRef} type="file" accept=".pdf,.png,.jpg,.jpeg,.webp,.txt" aria-label="Invoice file" disabled={working} />
            <button className="btn btn-primary wizard-btn" disabled={working} onClick={() => fileRef.current?.files?.[0] && add(() => api.processFile(fileRef.current.files[0]))}>
              Add this file
            </button>
          </div>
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
      {effective === 2 && (
        <div>
          <p>{finished ? 'The agent has finished. Its steps, as it recorded them:' : 'The agent is checking the invoice…'}</p>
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
        </div>
      )}
      {effective === 3 && invoice && (
        <div className="simple-result" role="status">
          <p className="simple-result-sentence">{resultSentence(invoice)}</p>
          {awaitsDecision(invoice) && (
            <button className="btn btn-primary wizard-btn" onClick={() => onReview(invoice._id)}>
              Review now
            </button>
          )}
        </div>
      )}
    </Wizard>
  );
}
