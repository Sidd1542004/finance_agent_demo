// The goal "Prepare the payment run" (payers): a proposal to schedule each
// approved invoice that has no payment yet, on its due date (or the next date
// a payment can go, when the due date has passed or is not a business day),
// with warnings: the supplier's bank details are not verified, or a query to
// the supplier about the invoice is still open.
//
//   gather_payables -> gather_context -> gather_invoice (one per step) -> propose
//     -> explain -> await_person -> act -> verify -> ... -> summarize   (decisionNodes.js)
//
// Scheduling goes through the existing service when a payer approves the
// proposal: its checks (amount, calendar, verified bank details, segregation of
// duties) all apply. Nothing is submitted to the bank here.

import { StateGraph, START, END } from '@langchain/langgraph';
import { effectiveRoles } from '../auth/roles.js';
import { RunState, useTool, seenNow, step, runtimeOf } from './graphState.js';
import { invoiceFacts, paymentProposalFor, orderProposals } from './proposals.js';
import { withDecisionNodes } from './decisionNodes.js';

const TO_SCHEDULE = ['approved', 'payment_failed'];

async function gatherPayables(state, config) {
  const started = Date.now();
  const r = await useTool(state, config, 'list_invoices', { filter: 'pay', limit: 50 });
  if (!r.ok)
    return {
      stopped: r.limit ? 'tool_limit' : 'tool_failed',
      toolCalls: r.record ? [r.record] : [],
      steps: [step('gather_payables', 'Could not list the approved invoices.', started)],
    };
  const queue = (r.result.items || []).filter((i) => TO_SCHEDULE.includes(i.status)).map((i) => i.id);
  return {
    goal: 'prepare_payment_run',
    queue,
    cursor: 0,
    toolCalls: [r.record],
    seen: seenNow(config),
    steps: [step('gather_payables', `${queue.length} approved invoice${queue.length === 1 ? '' : 's'} not yet scheduled.`, started)],
  };
}

async function gatherContext(state, config) {
  const started = Date.now();
  const suppliers = await useTool(state, config, 'list_suppliers', {});
  const queries = await useTool(state, config, 'list_supplier_queries', {});
  const bank = {};
  for (const s of suppliers.ok ? suppliers.result.items || [] : []) if (s.abn) bank[s.abn] = s.status || (s.state === 'verified' ? 'verified' : 'unverified');
  const openQueries = queries.ok ? (queries.result.items || []).map((q) => q.invoiceId).filter(Boolean) : [];
  return {
    context: { bank, openQueries },
    toolCalls: [suppliers.record, queries.record].filter(Boolean),
    seen: seenNow(config),
    steps: [
      step(
        'gather_context',
        `Bank details for ${Object.keys(bank).length} suppliers; ${openQueries.length} open quer${openQueries.length === 1 ? 'y' : 'ies'} to suppliers.`,
        started,
      ),
    ],
  };
}

async function gatherInvoice(state, config) {
  const started = Date.now();
  const id = state.queue[state.cursor];
  const r = await useTool(state, config, 'get_invoice', { invoiceId: id });
  if (!r.ok && r.limit) return { stopped: 'tool_limit', steps: [step('gather_invoice', 'Stopped: the run reached its limit of tool calls.', started)] };
  const calls = [r.record];
  let facts = r.ok ? invoiceFacts(r.result) : null;
  if (facts) {
    // The due date if a payment can go then; otherwise the next possible date.
    let date = null;
    let time = null;
    if (facts.dueDate) {
      const s = await useTool({ ...state, toolCalls: state.toolCalls.concat(calls) }, config, 'check_payment_slot', { date: facts.dueDate });
      if (s.record) calls.push(s.record);
      if (s.ok) {
        date = s.result.ok ? s.result.date : s.result.suggestion?.date || null;
        time = s.result.ok ? null : s.result.suggestion?.time || null;
      }
    }
    facts = { ...facts, payOn: date, payAt: time };
  }
  return {
    cursor: state.cursor + 1,
    toolCalls: calls,
    seen: seenNow(config),
    items: facts ? [facts] : [],
    steps: [
      step(
        'gather_invoice',
        facts ? `${facts.invoiceNumber || 'An invoice'}: ${facts.payOn ? `can be paid on ${facts.payOn}` : 'no payment date found'}.` : `Could not read one invoice (${r.status}).`,
        started,
      ),
    ],
  };
}

function propose(state, config) {
  const started = Date.now();
  const { limits, starterRoles } = runtimeOf(config);
  const seen = new Set(state.seen);
  const open = new Set(state.context.openQueries || []);
  const list = state.items
    .filter((f) => seen.has(f.id) && f.payOn)
    .map((f) => paymentProposalFor(f, { date: f.payOn, nextSlot: f.payAt, bank: state.context.bank?.[f.supplierAbn] || 'unverified', openQuery: open.has(f.id) }))
    .filter(Boolean);
  const { proposals, cut } = orderProposals(list, effectiveRoles(starterRoles), limits.proposals);
  return {
    proposals,
    at: 0,
    ...(cut ? { stopped: 'proposal_limit' } : {}),
    steps: [step('propose', `${proposals.length} payment${proposals.length === 1 ? '' : 's'} to schedule.`, started)],
  };
}

const afterPayables = (s) => (s.stopped || s.queue.length === 0 ? 'propose' : 'gather_context');
const afterContext = (s) => (s.stopped ? 'propose' : 'gather_invoice');
const afterInvoice = (s) => (s.stopped || s.cursor >= s.queue.length ? 'propose' : 'gather_invoice');

export function paymentsGraph() {
  const g = new StateGraph(RunState)
    .addNode('gather_payables', gatherPayables)
    .addNode('gather_context', gatherContext)
    .addNode('gather_invoice', gatherInvoice)
    .addNode('propose', propose)
    .addEdge(START, 'gather_payables')
    .addConditionalEdges('gather_payables', afterPayables, ['gather_context', 'propose'])
    .addConditionalEdges('gather_context', afterContext, ['gather_invoice', 'propose'])
    .addConditionalEdges('gather_invoice', afterInvoice, ['gather_invoice', 'propose']);
  return withDecisionNodes(g).addEdge('summarize', END);
}
