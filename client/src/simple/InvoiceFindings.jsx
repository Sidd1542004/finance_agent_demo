import { useState } from 'react';
import { money, day, STATUS } from '../format.js';
import { checkSentence, statusSentence } from './plain.js';
import { splitChecks, quantityRows, stateSentence, notReadYet } from './review.js';
import { Documents } from '../views/Invoices.jsx';
import { historyLine } from './flows.js';
import { AgentDone, scheduleProblemText } from './agentDone.js';

// What the agent found on one invoice, in plain words: the state sentence, the
// problems (always shown, never hidden), what the agent did on its own, the
// documents, the quantities, the history and the checks that passed. Used by the review wizard's first step and
// by the invoice page.
export function InvoiceFindings({ detail, state, history = [], unreadHint = '' }) {
  const [showPassed, setShowPassed] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const inv = detail.invoice;
  const e = inv.extracted || {};
  const { problems, passed } = splitChecks(inv.checks || []);
  const rows = quantityRows(inv);
  const unread = notReadYet(detail);
  return (
    <>
      {unread ? (
        <>
          <p className="review-sentence">The agent has not read this invoice yet.</p>
          <p className="review-unread" role="note">
            It arrived ({inv.source?.filename || 'a file'}), but it stopped before the agent started, so nothing has been checked. {unreadHint}
          </p>
        </>
      ) : (
        <>
          <p className="review-sentence">{stateSentence(state.state)}</p>
          <p className="hint">
            {money(e.total, e.currency || 'AUD')}
            {e.dueDate ? `, due ${day(e.dueDate)}` : ''}. {statusSentence(inv.status)}
          </p>
        </>
      )}
      {unread ? null : problems.length ? (
        <ul className="review-problems" aria-label="Problems">
          {problems.map((c) => (
            <li key={c.id}>{checkSentence(c)}</li>
          ))}
        </ul>
      ) : (
        <p className="review-ok">The agent found no problems.</p>
      )}
      {scheduleProblemText(inv) && (
        <p className="review-unread" role="note">
          {scheduleProblemText(inv)}
        </p>
      )}
      <AgentDone invoice={inv} />
      {detail.documents && <Documents invoiceId={inv._id} documents={detail.documents} />}
      {rows.length > 0 && (
        <div className="review-table">
          <table className="data-table">
            <thead>
              <tr>
                <th>Item</th>
                <th className="num">Ordered</th>
                <th className="num">Delivered</th>
                <th className="num">Billed</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.item} className={r.differs ? 'review-differs' : undefined}>
                  <td>
                    {r.item}
                    {r.priceDiffers ? ` (billed ${money(r.billedPrice)} each, PO ${money(r.poPrice)})` : ''}
                  </td>
                  <td className="num">{r.ordered}</td>
                  <td className="num">{r.delivered}</td>
                  <td className={r.differs ? 'num data-problem' : 'num'}>{r.billed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {history.length > 0 && (
        <div>
          <button className="link review-toggle" aria-expanded={showHistory} onClick={() => setShowHistory((v) => !v)}>
            {showHistory ? 'Hide the history' : `History (${history.length})`}
          </button>
          {showHistory && (
            <ol className="review-history" aria-label="History">
              {history.map((h, i) => (
                <li key={h._id || i}>
                  {historyLine(h, Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [k, v.label])))}
                  {h.reason ? <span className="hint"> Note: {h.reason}</span> : null}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
      {passed.length > 0 && (
        <div>
          <button className="link review-toggle" aria-expanded={showPassed} onClick={() => setShowPassed((v) => !v)}>
            {showPassed ? 'Hide the checks that passed' : `Show checks that passed (${passed.length})`}
          </button>
          {showPassed && (
            <ul className="review-passed">
              {passed.map((c) => (
                <li key={c.id}>{checkSentence(c)}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
