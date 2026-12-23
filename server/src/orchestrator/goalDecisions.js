// The goal "Prepare my decisions" (docs/agentic-analysis.md §10.2): for the
// person who started the run, the invoices waiting for a decision they may take.
//
//   gather_queue -> gather_invoice (one invoice per step, until the queue is done) -> summarize
//
// Every node reads through the Phase 1 tools as that person (roles, masking and
// the tool audit entry apply), one node per step, so a run can stop between any
// two steps and go on in a later request from its checkpoint (runs.js).

import { StateGraph, START, END } from '@langchain/langgraph';
import { RunState, useTool, seenNow } from './graphState.js';

// The decisions a person makes on an invoice waiting for one (the same list as Simple mode's tasks).
export const DECISIONS = Object.freeze(['approve', 'approve_received', 'reject', 'hold', 'request_correction', 'edit_fields', 'link_po', 'rerun', 'clear_duplicate']);
const QUEUE_LIMIT = 50;

const text = (v) => (v && typeof v === 'object' ? (v.untrusted_text ?? null) : (v ?? null));

/** The compact facts kept for one invoice (no invoice text, no bank details). */
export function invoiceFacts(d) {
  return {
    id: d.id,
    invoiceNumber: d.invoiceNumber ?? null,
    supplier: text(d.supplier),
    total: d.total ?? null,
    currency: d.currency ?? null,
    status: d.status ?? null,
    dueDate: d.dueDate ?? null,
    failedChecks: (d.checks || []).filter((c) => c.status === 'fail' || (c.status === 'unverified' && c.blocking)).map((c) => c.id),
    actions: (d.actions || []).filter((a) => a.enabled && a.permitted && DECISIONS.includes(a.id)).map((a) => a.id),
  };
}

const step = (node, summary, started) => ({ node, summary, ms: Date.now() - started });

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
  const mine = facts && facts.actions.length > 0;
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

function summarize(state) {
  const started = Date.now();
  const n = state.items.length;
  const summary = {
    decisions: n,
    invoices: state.items.map((i) => i.id),
    stoppedEarly: state.stopped,
    text:
      (n === 0 ? 'Nothing is waiting for your decision.' : `${n} invoice${n === 1 ? ' is' : 's are'} waiting for your decision.`) +
      (state.stopped === 'tool_limit' ? ' The run stopped at its limit of tool calls, so some invoices were not looked at.' : ''),
  };
  return { summary, steps: [step('summarize', summary.text, started)] };
}

const afterInvoice = (state) => (state.stopped || state.cursor >= state.queue.length ? 'summarize' : 'gather_invoice');

/** The graph, not yet compiled (runs.js compiles it with the checkpointer). */
export function decisionsGraph() {
  return new StateGraph(RunState)
    .addNode('gather_queue', gatherQueue)
    .addNode('gather_invoice', gatherInvoice)
    .addNode('summarize', summarize)
    .addEdge(START, 'gather_queue')
    .addConditionalEdges('gather_queue', (s) => (s.stopped || s.queue.length === 0 ? 'summarize' : 'gather_invoice'), ['gather_invoice', 'summarize'])
    .addConditionalEdges('gather_invoice', afterInvoice, ['gather_invoice', 'summarize'])
    .addEdge('summarize', END);
}
