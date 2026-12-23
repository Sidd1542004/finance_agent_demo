// The "Add an invoice" wizard's words (SimpleApp: screen=add): the agent's
// stages in plain words, from the run steps the server stores (agent/core/loop.js),
// and the one-sentence result.

import { isProblem, statusSentence } from './plain.js';

export const STAGE_PLAIN = Object.freeze({
  receive: 'Received the invoice',
  understand: 'Read the supplier, the amounts and the lines',
  decide: 'Checked it against the purchase order, the delivery and the tax',
  act: 'Prepared it for a person (nothing is approved or paid)',
  verify: 'Made sure no payment was made',
  escalate: 'Listed anything that needs a person',
});
export const STAGES = Object.keys(STAGE_PLAIN);

/** The stages as rows: [{ stage, label, state: 'waiting' | 'done' | 'error' | 'skipped', ms }], `shown` of them revealed. */
export function stageRows(steps = [], shown = Infinity) {
  return STAGES.map((stage, i) => {
    const s = steps.find((x) => x.stage === stage);
    const state = i < shown && s ? (s.status === 'error' ? 'error' : s.status === 'skipped' ? 'skipped' : 'done') : 'waiting';
    return { stage, label: STAGE_PLAIN[stage], state, ms: s?.ms ?? null };
  });
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "SCP-7731 from Southern Cross Pallets Pty Ltd: <status sentence> The agent found 1 problem." */
export function resultSentence(invoice) {
  const e = invoice?.extracted || {};
  const who = [e.invoiceNumber ? `Invoice ${e.invoiceNumber}` : 'The invoice', e.vendorName ? `from ${e.vendorName}` : null].filter(Boolean).join(' ');
  const problems = (invoice?.checks || []).filter(isProblem).length;
  return `${who}: ${statusSentence(invoice?.status)} ${problems ? `The agent found ${plural(problems, 'problem')}.` : 'The agent found no problems.'}`;
}

/** Does the person have something to do on it now (so "Review now" makes sense)? */
export const awaitsDecision = (invoice) => ['under_review', 'needs_review', 'on_hold'].includes(invoice?.status);
