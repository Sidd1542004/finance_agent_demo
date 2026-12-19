// The nodes every goal shares once its proposals are made (docs/agentic-analysis.md §10.2):
//
//   explain -> await_person -> act -> verify -> (the next proposal: await_person) ... -> summarize
//
// explain       one model call for the reasons (reasons.js), within the run's limits; audit proposal_made.
// await_person  pure: interrupt() with the proposal's id, one proposal per interrupt. LangGraph runs
//               this node again from its start when the person answers, so it changes nothing.
// act           only in the request of the person answering this proposal (runs.js sets that
//               request's runtime), as that person, through the existing service: its roles, note
//               rules, segregation of duties, compare-and-set and audit entry all apply, and the
//               entry says which run proposed it. A record that changed since it was proposed is
//               reported, never acted on with other arguments. In any other request, act does
//               nothing and the proposal is asked again.
// verify        re-reads the record and checks it reached the status the action gives.

import { interrupt } from '@langchain/langgraph';
import { performInvoiceAction } from '../services/invoices.js';
import { PROPOSED_BY, CHANGED } from '../services/invoiceActions.js';
import { recordAudit } from '../services/runs.js';
import { runtimeOf, useTool, step } from './graphState.js';
import { writeReasons } from './reasons.js';
import { PROPOSAL_KINDS } from './proposals.js';

const REACHES = { approve: 'approved', approve_received: 'approved', hold: 'on_hold', reject: 'rejected', schedule_payment: 'payment_pending' };
export const CHANGED_SINCE_PROPOSED = 'This invoice changed since it was proposed, so nothing was done. Look at it again.';

const audit = (runId, actor, action, detail) =>
  recordAudit({
    subjectKind: 'orchestrator',
    subjectId: runId,
    actor: actor?.name || 'Agent',
    actorId: actor && !actor.system ? String(actor.id) : null,
    action,
    detail: JSON.stringify(detail),
  });

const setProposal = (proposals, i, patch) => proposals.map((p, j) => (j === i ? { ...p, ...patch } : p));
const nextWaiting = (proposals, from = 0) => proposals.findIndex((p, j) => j >= from && p.status === 'waiting');

export async function explain(state, config) {
  const started = Date.now();
  const rt = runtimeOf(config);
  const mayCall = state.llm.calls < rt.limits.modelCalls;
  const { proposals, call, rejected, fallback } = await writeReasons(state.proposals, { ...rt.model, mayCall });
  const llm = call
    ? {
        calls: state.llm.calls + 1,
        promptTokens: state.llm.promptTokens + (call.promptTokens || 0),
        completionTokens: state.llm.completionTokens + (call.completionTokens || 0),
        ms: state.llm.ms + (call.ms || 0),
      }
    : state.llm;
  for (const p of proposals) {
    await audit(rt.runId, null, 'proposal_made', { proposalId: p.id, kind: p.kind, invoiceId: p.invoiceId, invoiceNumber: p.invoiceNumber, roles: p.roles, reason: p.why.source });
  }
  const ai = proposals.filter((p) => p.why.source === 'ai').length;
  const words = !call
    ? mayCall
      ? 'reasons written from the records (no AI reader key)'
      : 'reasons written from the records (model-call limit reached)'
    : fallback
      ? `reasons written from the records (the model did not answer: ${fallback})`
      : `${ai} of ${proposals.length} reasons written by the AI${rejected.length ? `, ${rejected.length} replaced by the records' reason` : ''}`;
  return {
    proposals,
    llm,
    at: Math.max(0, nextWaiting(proposals)),
    steps: [step('explain', `${proposals.length} proposal${proposals.length === 1 ? '' : 's'}: ${words}.`, started)],
  };
}

export function awaitPerson(state) {
  const p = state.proposals[state.at];
  const answer = interrupt({ proposalId: p.id });
  return { answer: answer && answer.proposalId === p.id ? answer : null };
}

export async function act(state, config) {
  const started = Date.now();
  const rt = runtimeOf(config);
  const i = state.at;
  const p = state.proposals[i];
  const answer = state.answer;
  // Only in the request of the person who answered this proposal.
  if (!answer || !rt.resume || rt.resume.proposalId !== p.id || answer.proposalId !== p.id) {
    return { answer: null, acted: false, steps: [step('act', `${p.id}: no answer in this request; asked again.`, started)] };
  }
  const by = { name: rt.actor.name, at: new Date().toISOString() };
  const done = (patch, summary, result) => ({
    answer: null,
    acted: true,
    proposals: setProposal(state.proposals, i, { ...patch, decidedBy: by }),
    steps: [step('act', summary, started)],
    _result: result,
  });
  let out;
  if (answer.decision === 'reject') {
    out = done({ status: 'rejected', reason: answer.note }, `${p.id}: rejected by ${by.name}.`, { outcome: 'rejected' });
  } else if (p.kind === 'ask_supplier') {
    // The person drafts and sends it on the invoice's "Ask the supplier" panel; nothing is drafted here.
    out = done({ status: 'approved', outcome: 'open_panel' }, `${p.id}: ${by.name} opens Ask the supplier.`, { outcome: 'open_panel' });
  } else {
    const read = await useTool(state, config, 'get_invoice', { invoiceId: p.invoiceId });
    const calls = read.record ? [read.record] : [];
    if (!read.ok) {
      out = done(
        { status: 'failed', message: read.limit ? 'The run reached its limit of tool calls.' : 'The invoice could not be read.' },
        `${p.id}: could not read the invoice.`,
        {
          outcome: 'failed',
        },
      );
    } else if (read.result.status !== p.fromStatus) {
      out = done({ status: 'changed', message: CHANGED_SINCE_PROPOSED }, `${p.id}: changed since proposed; nothing done.`, { outcome: 'changed', status: read.result.status });
    } else {
      const input = { note: answer.note, ...(p.args || {}) };
      input[PROPOSED_BY] = rt.runId;
      try {
        await performInvoiceAction(p.invoiceId, p.action, input, rt.actor);
        out = done(
          { status: 'approved', outcome: 'done', note: answer.note, noteEdited: answer.note !== p.note },
          `${p.id}: ${PROPOSAL_KINDS[p.kind].label.toLowerCase()} by ${by.name}.`,
          {
            outcome: 'done',
          },
        );
      } catch (err) {
        const status = Number.isInteger(err?.status) ? err.status : 500;
        if (status === 409 && err.message === CHANGED) {
          out = done({ status: 'changed', message: CHANGED_SINCE_PROPOSED }, `${p.id}: changed since proposed; nothing done.`, { outcome: 'changed' });
        } else if (status === 403 || status === 400 || status === 409) {
          // Not this person, not with this note, or a rule refuses it now (unverified bank details, ...):
          // the proposal stays, with the service's message, for someone who may, or to be rejected.
          out = {
            answer: null,
            acted: true,
            proposals: setProposal(state.proposals, i, { message: err.message, lastRefusedBy: by }),
            steps: [step('act', `${p.id}: refused for ${by.name} (${status}); still waiting.`, started)],
            _result: { outcome: 'refused', status, message: err.message },
          };
        } else {
          out = done({ status: 'failed', message: 'The action could not be completed.' }, `${p.id}: the action could not be completed.`, { outcome: 'failed', status });
        }
      }
    }
    out.toolCalls = calls;
  }
  const { _result, ...update } = out;
  await audit(rt.runId, rt.actor, 'proposal_result', { proposalId: p.id, kind: p.kind, invoiceId: p.invoiceId, ..._result });
  return update;
}

export async function verify(state, config) {
  const started = Date.now();
  const i = state.at;
  const p = state.proposals[i];
  let proposals = state.proposals;
  const toolCalls = [];
  let summary = `${p.id}: ${p.status}.`;
  if (p.status === 'approved' && p.outcome === 'done') {
    const read = await useTool(state, config, 'get_invoice', { invoiceId: p.invoiceId });
    if (read.record) toolCalls.push(read.record);
    const reached = read.ok && read.result.status === REACHES[p.kind];
    proposals = setProposal(proposals, i, { verified: reached, resultStatus: read.ok ? read.result.status : null });
    summary = reached
      ? `${p.id}: checked, ${p.invoiceNumber || 'the invoice'} is now ${read.result.status.replace(/_/g, ' ')}.`
      : `${p.id}: done, but the invoice is not in the expected status.`;
  }
  // The same proposal again if it is still waiting (refused for that person), otherwise the next.
  const again = proposals[i].status === 'waiting' ? i : nextWaiting(proposals, i + 1);
  return { proposals, toolCalls, at: again === -1 ? i : again, steps: [step('verify', summary, started)] };
}

export function summarize(state) {
  const started = Date.now();
  const count = (s) => state.proposals.filter((p) => p.status === s).length;
  const n = state.proposals.length;
  const parts = [
    count('approved') && `${count('approved')} approved`,
    count('rejected') && `${count('rejected')} rejected`,
    count('changed') && `${count('changed')} changed since proposed`,
    count('failed') && `${count('failed')} could not be done`,
  ].filter(Boolean);
  const looked = state.items.length;
  const text =
    (n === 0
      ? looked
        ? `Nothing to propose: ${looked} invoice${looked === 1 ? '' : 's'} need${looked === 1 ? 's' : ''} a person to look at ${looked === 1 ? 'it' : 'them'}.`
        : 'Nothing is waiting for you.'
      : `${n} proposal${n === 1 ? '' : 's'}: ${parts.join(', ') || 'none decided'}.`) +
    (state.stopped === 'tool_limit' ? ' The run stopped at its limit of tool calls.' : '') +
    (state.stopped === 'proposal_limit' ? ' There were more than the run may propose; run it again for the rest.' : '');
  const summary = { proposals: n, looked, decided: Object.fromEntries(['approved', 'rejected', 'changed', 'failed'].map((s) => [s, count(s)])), stoppedEarly: state.stopped, text };
  return { summary, steps: [step('summarize', text, started)] };
}

// ----- routing -----

export const afterProposals = (s) => (s.proposals.length ? 'explain' : 'summarize');
export const afterExplain = (s) => (nextWaiting(s.proposals) === -1 ? 'summarize' : 'await_person');
export const afterAct = (s) => (s.acted ? 'verify' : 'await_person');
export const afterVerify = (s) => (nextWaiting(s.proposals) === -1 ? 'summarize' : 'await_person');

/** Add the shared nodes and edges to a goal's graph builder (after its `propose` node). */
export function withDecisionNodes(builder) {
  return builder
    .addNode('explain', explain)
    .addNode('await_person', awaitPerson)
    .addNode('act', act)
    .addNode('verify', verify)
    .addNode('summarize', summarize)
    .addConditionalEdges('propose', afterProposals, ['explain', 'summarize'])
    .addConditionalEdges('explain', afterExplain, ['await_person', 'summarize'])
    .addEdge('await_person', 'act')
    .addConditionalEdges('act', afterAct, ['await_person', 'verify'])
    .addConditionalEdges('verify', afterVerify, ['await_person', 'summarize']);
}
