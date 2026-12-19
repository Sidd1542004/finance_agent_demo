// The goal "Prepare my decisions" (docs/agentic-analysis.md §10.2): for the
// person who started the run, the invoices waiting for a decision they may take,
// and a proposal for each one a rule fits.
//
//   gather_queue -> gather_invoice (one invoice per step) -> propose -> explain
//     -> await_person -> act -> verify -> ... -> summarize        (decisionNodes.js)
//
// Every read goes through the Phase 1 tools as the person driving the request
// (roles, masking and the tool audit entry apply). Proposals are built by code
// (proposals.js); the model only writes the reasons (reasons.js).

import { StateGraph, START, END } from '@langchain/langgraph';
import { effectiveRoles } from '../auth/roles.js';
import { RunState, useTool, seenNow, step, runtimeOf } from './graphState.js';
import { invoiceFacts, isMine, decisionProposalsFor, orderProposals } from './proposals.js';
import { withDecisionNodes } from './decisionNodes.js';

const QUEUE_LIMIT = 50;

async function gatherQueue(state, config) {
  const started = Date.now();
  const r = await useTool(state, config, 'list_invoices', { filter: 'waiting', limit: QUEUE_LIMIT });
  if (!r.ok)
    return {
      stopped: r.limit ? 'tool_limit' : 'tool_failed',
      toolCalls: r.record ? [r.record] : [],
      steps: [step('gather_queue', 'Could not list the invoices waiting.', started)],
    };
  const queue = (r.result.items || []).map((i) => i.id).filter(Boolean);
  return {
    goal: 'prepare_decisions',
    queue,
    cursor: 0,
    toolCalls: [r.record],
    seen: seenNow(config),
    steps: [step('gather_queue', `${queue.length} invoice${queue.length === 1 ? '' : 's'} waiting for a decision.`, started)],
  };
}

async function gatherInvoice(state, config) {
  const started = Date.now();
  const id = state.queue[state.cursor];
  const r = await useTool(state, config, 'get_invoice', { invoiceId: id });
  if (!r.ok && r.limit) return { stopped: 'tool_limit', steps: [step('gather_invoice', 'Stopped: the run reached its limit of tool calls.', started)] };
  const facts = r.ok ? invoiceFacts(r.result) : null;
  const mine = facts && isMine(facts);
  return {
    cursor: state.cursor + 1,
    toolCalls: [r.record],
    seen: seenNow(config),
    items: mine ? [facts] : [],
    steps: [
      step(
        'gather_invoice',
        !r.ok
          ? `Could not read one invoice (${r.status}).`
          : mine
            ? `${facts.invoiceNumber || 'An invoice'}: yours to decide.`
            : `${facts.invoiceNumber || 'An invoice'}: nothing for you to decide.`,
        started,
      ),
    ],
  };
}

/** Code, not the model: a proposal per invoice a rule fits; ids only from this run's tool results. */
function propose(state, config) {
  const started = Date.now();
  const { limits, starterRoles } = runtimeOf(config);
  const seen = new Set(state.seen);
  const list = state.items.filter((f) => seen.has(f.id)).flatMap(decisionProposalsFor);
  const { proposals, cut } = orderProposals(list, effectiveRoles(starterRoles), limits.proposals);
  const left = state.items.length - new Set(proposals.map((p) => p.invoiceId)).size;
  return {
    proposals,
    at: 0,
    ...(cut ? { stopped: 'proposal_limit' } : {}),
    steps: [
      step(
        'propose',
        `${proposals.length} proposal${proposals.length === 1 ? '' : 's'}${left > 0 ? `; ${left} invoice${left === 1 ? '' : 's'} left for you to look at` : ''}.`,
        started,
      ),
    ],
  };
}

const afterQueue = (s) => (s.stopped || s.queue.length === 0 ? 'propose' : 'gather_invoice');
const afterInvoice = (s) => (s.stopped || s.cursor >= s.queue.length ? 'propose' : 'gather_invoice');

/** The graph, not yet compiled (runs.js compiles it with the checkpointer). */
export function decisionsGraph() {
  const g = new StateGraph(RunState)
    .addNode('gather_queue', gatherQueue)
    .addNode('gather_invoice', gatherInvoice)
    .addNode('propose', propose)
    .addEdge(START, 'gather_queue')
    .addConditionalEdges('gather_queue', afterQueue, ['gather_invoice', 'propose'])
    .addConditionalEdges('gather_invoice', afterInvoice, ['gather_invoice', 'propose']);
  return withDecisionNodes(g).addEdge('summarize', END);
}
