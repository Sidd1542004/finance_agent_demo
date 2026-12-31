// What the agent did on its own to one invoice (server/src/services/automation.js:
// invoice.automation.done), shown on the invoice as "Done by the agent: ...", in Simple
// view (the review wizard's first step and the invoice page) and in Full view. And the
// helpers of the "Record the delivery slip" form, which makes the agent check the
// invoice again. Nothing here decides anything. createElement, so the tests run in Node.

import React from 'react';
import { routeSearch } from './route.js';

const h = React.createElement;

/** The invoice's automation entries, oldest first: [{ key, kind, label, text, at, original }]. */
export function agentDoneItems(invoice) {
  return (invoice?.automation?.done || []).map((d, i) => ({
    key: `${d.kind}-${i}`,
    kind: d.kind,
    label: d.label || d.kind,
    text: `Done by the agent: ${d.text}`,
    at: d.at || null,
    // A duplicate's original, to open it.
    original: d.link?.invoiceId ? { id: d.link.invoiceId, invoiceNumber: d.link.invoiceNumber || null } : null,
  }));
}

/** Why the agent could not schedule the payment, while that is still so (approved, no payment): text or null. */
export function scheduleProblemText(invoice) {
  const p = invoice?.automation?.scheduleProblem;
  return p && invoice.status === 'approved' ? `The agent could not schedule the payment: ${p.reason}` : null;
}

const REREAD_POLL_MS = 10000;
/** Is the invoice waiting to be read again by the AI reader, which was busy (server: services/reread.js)? */
export const rereadWaiting = (invoice) => ['waiting', 'running'].includes(invoice?.reread?.status);

// The agent's own steps (an email to the supplier, a rejection) follow the reading by some seconds.
const AFTER_REREAD_MS = 60000;
/** Is there more to come on an open page: still waiting, or read again within the last minute? */
export const rereadWatching = (invoice, now = Date.now()) =>
  rereadWaiting(invoice) || (invoice?.reread?.status === 'done' && now - new Date(invoice.reread.endedAt).getTime() < AFTER_REREAD_MS);

/** "Agent waiting to re-read with the AI (busy)", with the attempts made so far; null when it is not waiting. */
export function rereadText(invoice) {
  if (!rereadWaiting(invoice)) return null;
  const { attempts = 0, maxAttempts, status, nextAt, stage, code, reason } = invoice.reread;
  if (stage === 'act') {
    // On record while the agent works; said only if it did not finish.
    if (status === 'running' || (code === 'interrupted' && new Date(nextAt) > new Date())) return null;
    return `The agent has not finished its next step on this invoice (${String(reason || 'it was stopped').replace(/\.$/, '')}). It tries again by itself; nobody needs to do anything yet.`;
  }
  if (status === 'running') return `Agent waiting to re-read with the AI (busy). Trying now (attempt ${attempts} of ${maxAttempts}).`;
  const at = nextAt ? new Date(nextAt).toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit' }) : 'soon';
  return `Agent waiting to re-read with the AI (busy). Attempt ${attempts + 1} of ${maxAttempts} at about ${at}. It goes on by itself; nobody needs to do anything yet.`;
}

/** While an open invoice waits for the AI, load it again every few seconds, so what the agent did shows by itself. */
export function useRereadRefresh(invoice, reload) {
  const watching = rereadWatching(invoice);
  const latest = React.useRef(reload);
  latest.current = reload;
  React.useEffect(() => {
    if (!watching) return undefined;
    const refresh = () => {
      window.dispatchEvent(new Event('foa:agent-wake')); // agentQueue.js: the open page keeps it going
      return Promise.resolve(latest.current()).catch(() => {});
    };
    const t = setInterval(refresh, REREAD_POLL_MS);
    return () => clearInterval(t);
  }, [watching]);
}

const when = (iso) => (iso ? new Date(iso).toLocaleString('en-AU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

/** The "Done by the agent" list, and what it is still waiting for; nothing when there is neither. */
export function AgentDone({ invoice }) {
  const items = agentDoneItems(invoice);
  const waiting = rereadText(invoice);
  if (!items.length && !waiting) return null;
  const note = waiting && h('p', { className: 'agent-waiting', role: 'status' }, waiting);
  if (!items.length) return note;
  const list = h(
    'section',
    { className: 'agent-done', 'aria-label': 'Done by the agent' },
    h('h3', { className: 'agent-done-title' }, 'Done by the agent'),
    h(
      'ul',
      { className: 'agent-done-list' },
      items.map((d) =>
        h(
          'li',
          { key: d.key, 'data-kind': d.kind },
          h('span', null, d.text),
          d.original
            ? h(
                React.Fragment,
                null,
                ' ',
                h(
                  'a',
                  { href: routeSearch({ screen: 'invoice', id: d.original.id }), className: 'agent-done-link' },
                  `Open the original${d.original.invoiceNumber ? ` (${d.original.invoiceNumber})` : ''}`,
                ),
              )
            : null,
          d.at ? h('span', { className: 'hint' }, ` ${when(d.at)}`) : null,
        ),
      ),
    ),
  );
  return note ? h(React.Fragment, null, note, list) : list;
}

// ---------- recording a delivery slip (the roles in Settings: slipRecorderRoles) ----------

/**
 * The purchase order lines a delivery slip can be recorded for, when this invoice waits for
 * one (goods with no delivery slip: the quantity check could not be confirmed): [{ sku,
 * description, ordered }], or [] when there is nothing to record.
 */
export function slipLines(detail) {
  const inv = detail?.invoice;
  const waiting = (inv?.checks || []).some((c) => c.id === 'quantity_match' && c.status === 'unverified' && c.blocking);
  if (!waiting || !detail?.po?.lines) return [];
  return detail.po.lines.filter((l) => l.kind !== 'service').map((l) => ({ sku: l.sku, description: l.description || l.sku, ordered: l.qty }));
}
// The server says whether this person may (Settings: slipRecorderRoles, administrators by default).
export const canRecordSlip = (detail, user) => Boolean(user) && detail?.mayRecordSlip === true && slipLines(detail).length > 0;

/** The slip file types accepted, for the file input. */
export const SLIP_ACCEPT = 'application/pdf,image/png,image/jpeg,.pdf,.png,.jpg,.jpeg';
const SLIP_TYPES = ['application/pdf', 'image/png', 'image/jpeg'];

/** Why this file can't be the slip, or null. The server checks the bytes again. `file`: { name, type, size }. */
export function slipFileProblem(file) {
  if (!file) return 'Attach the delivery slip (a PDF, JPG or PNG of it).';
  const byName = /\.(pdf|png|jpe?g)$/i.test(file.name || '');
  if (!SLIP_TYPES.includes(file.type) && !byName) return 'The delivery slip must be a PDF, JPG or PNG file.';
  if (file.size > 4 * 1024 * 1024) return 'The delivery slip file is larger than 4 MB.';
  return null;
}

/** The request body from the form: only the lines with a quantity. */
export function slipBody(poNumber, receivedOn, qty = {}) {
  return {
    poNumber,
    receivedOn,
    lines: Object.entries(qty)
      .filter(([, v]) => String(v).trim() !== '' && Number(v) > 0)
      .map(([sku, v]) => ({ sku, qty: Number(v) })),
  };
}

/** What happened after recording it, in one sentence. */
export function slipResultText(result) {
  const r = result?.rechecked || [];
  if (!r.length)
    return 'Delivery slip recorded. No waiting invoice was checked again (the agent’s re-check is off, or none was waiting for it): process the invoice again to check it.';
  const ready = r.filter((x) => x.ready).map((x) => x.invoiceNumber || 'an invoice');
  const still = r.filter((x) => !x.ready).map((x) => x.invoiceNumber || 'an invoice');
  return [
    'Delivery slip recorded, and the agent checked the waiting invoices again.',
    ready.length ? `Ready to approve now: ${ready.join(', ')}.` : null,
    still.length ? `Still needs a person: ${still.join(', ')}.` : null,
  ]
    .filter(Boolean)
    .join(' ');
}
