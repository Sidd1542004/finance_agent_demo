// What every agent-run graph keeps in its state (and so in its checkpoints):
// record ids, compact facts from the tools and the proposals; never invoice
// text, email bodies, bank details or the person's session. The runtime things a
// node needs (the tool context, which holds the signed-in person, and that
// person's answer to a proposal) are not in the state: runs.js gives them to the
// nodes for the length of one request (runtimeOf).

import { Annotation } from '@langchain/langgraph';
import { callTool } from './tools.js';

const last = (fallback) => Annotation({ reducer: (_, next) => next, default: fallback });
const append = () => Annotation({ reducer: (all, more) => all.concat(more ?? []), default: () => [] });
const union = () => Annotation({ reducer: (all, more) => [...new Set([...all, ...(more ?? [])])], default: () => [] });

export const RunState = Annotation.Root({
  goal: last(() => null),
  // Ids a tool returned in this run, kept across requests (provenance: a proposal may only name these).
  seen: union(),
  // { tool, ok, status?, ms } per tool call; { node, summary, ms } per node.
  toolCalls: append(),
  steps: append(),
  // Model calls and tokens.
  llm: last(() => ({ calls: 0, promptTokens: 0, completionTokens: 0, ms: 0 })),
  // The work list and how far along it is.
  queue: last(() => []),
  cursor: last(() => 0),
  items: append(),
  // Facts gathered once for the whole run (suppliers' bank status, open supplier queries).
  context: last(() => ({})),
  // The proposals, the one being decided (index), and the person's answer to it.
  proposals: last(() => []),
  at: last(() => 0),
  answer: last(() => null),
  // Did act do anything in this request (false: not the answering person's request; asked again)?
  acted: last(() => false),
  // Why the run stopped early, if a limit stopped it.
  stopped: last(() => null),
  summary: last(() => null),
});

const runtimes = new Map();

/** runs.js: what the nodes of this run may use during this request. */
export function setRuntime(runId, runtime) {
  runtimes.set(String(runId), runtime);
}
export function clearRuntime(runId) {
  runtimes.delete(String(runId));
}

/**
 * A node's runtime: { ctx, actor, limits, runId, model, resume? }, from the run id
 * in its config. `resume` is set only in the request of the person answering a
 * proposal: { proposalId, decision, note }.
 */
export function runtimeOf(config) {
  const r = runtimes.get(String(config?.configurable?.thread_id ?? ''));
  if (!r) throw new Error('This run is not being worked on in this request.');
  return r;
}

/** Call a tool for a node, within the run's tool-call limit. Returns { ok, result?, status?, limit?, record }. */
export async function useTool(state, config, name, args) {
  const { ctx, limits } = runtimeOf(config);
  if (state.toolCalls.length >= limits.toolCalls) return { ok: false, limit: true, record: null };
  const started = Date.now();
  try {
    const result = await callTool(ctx, name, args);
    return { ok: true, result, record: { tool: name, ok: true, ms: Date.now() - started } };
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    return { ok: false, status, record: { tool: name, ok: false, status, ms: Date.now() - started } };
  }
}

/** The ids the run's tools have returned so far in this request. */
export const seenNow = (config) => runtimeOf(config).ctx.seenIds();

/** A step record for a node. */
export const step = (node, summary, started) => ({ node, summary, ms: Date.now() - started });

/** Plain text from a tool view's field (outside text is wrapped as { untrusted_text }). */
export const plain = (v) => (v && typeof v === 'object' ? (v.untrusted_text ?? null) : (v ?? null));
