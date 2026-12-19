// Agent runs ("the agent proposes, people approve"; docs/agentic-analysis.md
// §10.3, §10.4). A run is a LangGraph graph with a checkpoint in MongoDB
// (checkpointer.js) and an OrchestratorRun record (the app's own view).
//
// - Started only by a signed-in person, never by the scheduler or a script.
// - A run may span requests. Each request runs its graph one node at a time
//   (every node is a breakpoint), for up to ORCHESTRATOR_RUN_SECONDS and at
//   least one node, then stops between nodes; the next request goes on from the
//   checkpoint, in this process or another one.
// - A lease on the record (leaseOwner, leaseUntil) lets one request drive a run
//   at a time; another gets 409. A dead request's lease expires.
// - Only the starter continues a run. A proposal waiting for a person may be
//   answered by anyone with its role (§11 decision 3): the route and this
//   service both check the role; the action then runs in that person's request,
//   as that person, through the existing service (segregation of duties and
//   every other rule apply).
// - Audit (subject "orchestrator", id = run id): run_started, proposal_made,
//   proposal_approved / proposal_rejected (by name), proposal_result,
//   run_completed, run_failed, run_cancelled, and each tool call (tools.js).

import { randomBytes } from 'node:crypto';
import { Command } from '@langchain/langgraph';
import { OrchestratorRun } from '../models/index.js';
import { config } from '../config.js';
import { hasRole, effectiveRoles } from '../auth/roles.js';
import { requireActor } from '../services/actor.js';
import { HttpError, recordAudit } from '../services/runs.js';
import { redactSecrets } from '../safeUri.js';
import { createToolContext } from './context.js';
import { checkpointer, deleteCheckpoints, forgetCheckpointer } from './checkpointer.js';
import { setRuntime, clearRuntime } from './graphState.js';
import { decisionsGraph } from './goalDecisions.js';
import { paymentsGraph } from './goalPayments.js';
import { WARNINGS } from './proposals.js';

export const RUN_LIMITS = Object.freeze({ proposals: 10, modelCalls: 3, toolCalls: 30 });

// The goals a person can start, with the roles that may start them.
export const GOALS = Object.freeze({
  prepare_decisions: Object.freeze({ label: 'Prepare my decisions', roles: Object.freeze(['reviewer', 'approver']), graph: decisionsGraph }),
  prepare_payment_run: Object.freeze({ label: 'Prepare the payment run', roles: Object.freeze(['payer']), graph: paymentsGraph }),
});

const NOT_FOUND = 'That agent run does not exist.';
const BUSY = 'This run is being worked on in another request. Try again in a moment.';
const NOT_WAITING = 'That proposal is not the one waiting for a decision: it was decided already, or the run moved on.';
const ENDED = ['completed', 'failed', 'cancelled'];

// The model for the reasons (reasons.js); tests put a stand-in here.
let model = null;
const modelOptions = () => model || { apiKey: config.groqApiKey, model: config.groqModel };
export function setRunModelForTests(options) {
  model = options;
}
const limitsNow = () => ({ ...RUN_LIMITS, ...(config.orchestrator.runLimits || {}) });

// ---------- the compiled graphs (one per goal, per process) ----------

const compiled = new Map();

async function graphFor(goal) {
  if (!compiled.has(goal)) {
    const builder = GOALS[goal].graph();
    // Every node is a breakpoint, so a request runs one node per call and can stop between any two.
    compiled.set(goal, builder.compile({ checkpointer: await checkpointer(), interruptBefore: Object.keys(builder.nodes) }));
  }
  return compiled.get(goal);
}

/** For the tests: forget the compiled graphs and the saver, as a restarted process would. */
export function forgetRunGraphs() {
  compiled.clear();
  forgetCheckpointer();
}

// ---------- the record, and what a person sees of it ----------

const newRunId = () => `run_${randomBytes(12).toString('base64url')}`;
const leaseMs = () => config.orchestrator.leaseSeconds * 1000;
const isPerson = (actor) => Boolean(actor && !actor.system && actor.sessionId);

const audit = (run, actor, action, detail = null) =>
  recordAudit({
    subjectKind: 'orchestrator',
    subjectId: run._id,
    actor: actor?.name || 'Agent',
    actorId: actor && !actor.system ? String(actor.id) : null,
    action,
    detail: detail === null ? null : JSON.stringify(detail),
  });

/** A proposal as `viewer` sees it: yours to decide now, or waiting for a role. */
function proposalView(p, run, viewer) {
  const now = run.status === 'waiting_for_person' && run.pending?.id === p.id;
  const mayAct = Boolean(viewer) && hasRole(viewer, ...p.roles);
  return {
    id: p.id,
    kind: p.kind,
    label: p.label,
    invoiceId: p.invoiceId,
    invoiceNumber: p.invoiceNumber,
    supplier: p.supplier,
    total: p.total,
    currency: p.currency,
    dueDate: p.dueDate,
    poNumber: p.poNumber,
    problems: p.problems,
    note: p.note,
    noteRequired: p.noteRequired,
    args: p.args,
    warnings: (p.warnings || []).map((w) => ({ id: w, text: WARNINGS[w] || w })),
    why: p.why,
    roles: p.roles,
    status: p.status,
    outcome: p.outcome || null,
    message: p.message || null,
    decidedBy: p.decidedBy || null,
    verified: p.verified ?? null,
    resultStatus: p.resultStatus || null,
    yours: p.status === 'waiting' && now && mayAct,
    waitingFor: p.status === 'waiting' && !(now && mayAct) ? p.roles[0] : null,
    upNext: p.status === 'waiting' && !now,
  };
}

/** What `viewer` sees of a run. */
export function runView(run, viewer = null) {
  return {
    id: run._id,
    goal: run.goal,
    label: GOALS[run.goal]?.label || run.goal,
    status: run.status,
    startedBy: { name: run.startedBy?.name || null, you: Boolean(viewer) && run.startedBy?.id === String(viewer.id) },
    steps: (run.steps || []).map((s) => ({ node: s.node, summary: s.summary, ms: s.ms })),
    toolCalls: (run.toolCalls || []).map((t) => ({ tool: t.tool, ok: t.ok, ...(t.status ? { status: t.status } : {}), ms: t.ms })),
    llm: run.llm,
    limits: run.limits,
    pending: run.pending ? proposalView(run.pending, run, viewer) : null,
    proposals: (run.proposals || []).map((p) => proposalView(p, run, viewer)),
    result: run.result || null,
    error: run.error || null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    finishedAt: run.finishedAt || null,
  };
}

// ---------- driving a run ----------

const cfgOf = (runId) => ({ configurable: { thread_id: String(runId) }, recursionLimit: 500 });
const interruptsOf = (state) => state.tasks.flatMap((t) => t.interrupts || []);

/** The run's record, kept in step with its graph's state, while this request holds the lease. */
async function mirror(runId, token, values, set = {}) {
  const res = await OrchestratorRun.updateOne(
    { _id: runId, leaseOwner: token, status: 'running' },
    {
      $set: {
        steps: values.steps || [],
        toolCalls: values.toolCalls || [],
        llm: values.llm,
        proposals: values.proposals || [],
        leaseUntil: new Date(Date.now() + leaseMs()),
        ...set,
      },
    },
  );
  return res.matchedCount === 1;
}

async function finish(run, token, actor, status, set, action, detail) {
  const done = await OrchestratorRun.findOneAndUpdate(
    { _id: run._id, leaseOwner: token, status: 'running' },
    { $set: { status, leaseOwner: null, leaseUntil: null, ...(ENDED.includes(status) ? { finishedAt: new Date(), pending: null } : {}), ...set } },
    { new: true },
  ).lean();
  if (done && ENDED.includes(status)) await deleteCheckpoints(run._id);
  if (done && action) await audit(done, actor, action, detail);
  return done;
}

/**
 * Run the graph from where it stands, one node at a time, while this request
 * has time (at least one node; and, after a person's answer, through act and
 * verify), holding the lease `token`. `resume`: the person's answer.
 */
async function drive(run, actor, token, resume = null) {
  const graph = await graphFor(run.goal);
  const cfg = cfgOf(run._id);
  const deadline = Date.now() + config.orchestrator.runSeconds * 1000;
  setRuntime(run._id, {
    ctx: createToolContext({ actor, runId: run._id }),
    actor,
    runId: run._id,
    limits: run.limits,
    starterRoles: run.startedBy.roles,
    model: modelOptions(),
    resume,
  });
  try {
    if (!run.graphStarted) {
      await graph.invoke({ goal: run.goal }, cfg); // stops before the first node
      await OrchestratorRun.updateOne({ _id: run._id, leaseOwner: token }, { $set: { graphStarted: true } });
    }
    let state;
    let ran = 0;
    let input = resume ? new Command({ resume }) : null;
    for (;;) {
      await graph.invoke(input, cfg); // one node
      input = null;
      ran += 1;
      state = await graph.getState(cfg);
      if (!state.next.length || interruptsOf(state).length) break;
      if (!(await mirror(run._id, token, state.values))) return OrchestratorRun.findById(run._id).lean(); // the lease was lost, or the run cancelled
      // After a person's answer the request goes on to the next proposal or the end (act, verify,
      // await_person and summarize are short), so a run never waits half-way for its starter.
      if (!resume && Date.now() >= deadline && ran >= 1) break;
    }
    const v = state.values;
    const record = { steps: v.steps, toolCalls: v.toolCalls, llm: v.llm, proposals: v.proposals };
    if (!state.next.length) {
      const done = await finish(run, token, actor, 'completed', { ...record, result: v.summary }, 'run_completed', {
        steps: v.steps.length,
        toolCalls: v.toolCalls.length,
        proposals: v.proposals.length,
        modelCalls: v.llm.calls,
      });
      return done || OrchestratorRun.findById(run._id).lean();
    }
    if (interruptsOf(state).length) {
      const pending = v.proposals[v.at];
      const waiting = await finish(run, token, actor, 'waiting_for_person', { ...record, pending });
      return waiting || OrchestratorRun.findById(run._id).lean();
    }
    return OrchestratorRun.findById(run._id).lean();
  } catch (err) {
    console.error(`Agent run ${run._id} failed: ${redactSecrets(err?.message ?? String(err))}`);
    const failed = await finish(run, token, actor, 'failed', { error: 'The agent could not finish this run.' }, 'run_failed', { error: 'internal' });
    return failed || OrchestratorRun.findById(run._id).lean();
  } finally {
    clearRuntime(run._id);
    await OrchestratorRun.updateOne({ _id: run._id, leaseOwner: token }, { $set: { leaseOwner: null, leaseUntil: null } });
  }
}

const claimLease = (filter) => {
  const token = randomBytes(16).toString('hex');
  const now = new Date();
  return OrchestratorRun.findOneAndUpdate(
    { ...filter, $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }] },
    { $set: { status: 'running', leaseOwner: token, leaseUntil: new Date(now.getTime() + leaseMs()) } },
    { new: true },
  )
    .lean()
    .then((run) => (run ? { run, token } : null));
};

// ---------- what the routes call ----------

/** Start a run of `goal` for the signed-in person, and drive it for this request. */
export async function startRun(actor, goal) {
  requireActor(actor);
  if (!isPerson(actor)) throw new HttpError(403, 'Agent runs are started by a signed-in person.');
  const g = Object.hasOwn(GOALS, goal) ? GOALS[goal] : null;
  if (!g) throw new HttpError(400, `Choose a goal: ${Object.keys(GOALS).join(', ')}.`);
  requireActor(actor, ...g.roles);
  const token = randomBytes(16).toString('hex');
  const run = (
    await OrchestratorRun.create({
      _id: newRunId(),
      goal,
      startedBy: { id: String(actor.id), name: actor.name, roles: [...actor.roles] },
      status: 'running',
      limits: limitsNow(),
      leaseOwner: token,
      leaseUntil: new Date(Date.now() + leaseMs()),
    })
  ).toObject();
  await audit(run, actor, 'run_started', { goal });
  return runView(await drive(run, actor, token), actor);
}

/** The starter goes on with a run that has more to do. Another request driving it: 409. */
export async function continueRun(actor, runId) {
  requireActor(actor);
  const run = await OrchestratorRun.findById(String(runId)).lean();
  if (!run || run.startedBy?.id !== String(actor.id)) throw new HttpError(404, NOT_FOUND);
  if (run.status !== 'running') return runView(run, actor);
  const claimed = await claimLease({ _id: run._id, status: 'running' });
  if (!claimed) throw new HttpError(409, BUSY);
  return runView(await drive(claimed.run, actor, claimed.token), actor);
}

/** The role a run's waiting proposal needs, for the route's own check (null: nothing waiting with that id). */
export async function proposalRoles(runId, proposalId) {
  const run = await OrchestratorRun.findById(String(runId)).select('status pending').lean();
  return run?.status === 'waiting_for_person' && run.pending?.id === String(proposalId) ? run.pending.roles : null;
}

/**
 * A person answers the waiting proposal: { decision: 'approve' | 'reject', note }.
 * Anyone with the proposal's role (checked here as well as in the route); the
 * action runs in this request, as this person, through the existing service.
 */
export async function decideProposal(actor, runId, proposalId, body = {}) {
  requireActor(actor);
  if (!isPerson(actor)) throw new HttpError(403, 'Proposals are decided by a signed-in person.');
  const run = await OrchestratorRun.findById(String(runId)).lean();
  if (!run) throw new HttpError(404, NOT_FOUND);
  const p = run.pending;
  if (run.status !== 'waiting_for_person' || !p || p.id !== String(proposalId)) throw new HttpError(409, NOT_WAITING);
  requireActor(actor, ...p.roles); // 403 without the role
  const decision = body.decision === 'approve' || body.decision === 'reject' ? body.decision : null;
  if (!decision) throw new HttpError(400, 'Choose approve or reject.');
  const note = String(body.note ?? (decision === 'approve' ? p.note : '') ?? '')
    .trim()
    .slice(0, 1000);
  if (decision === 'reject' && !note) throw new HttpError(400, 'Say why you reject the proposal.');
  if (decision === 'approve' && p.noteRequired && !note) throw new HttpError(400, 'This action needs a note.');
  const claimed = await claimLease({ _id: run._id, status: 'waiting_for_person', 'pending.id': p.id });
  if (!claimed) throw new HttpError(409, BUSY);
  await audit(run, actor, decision === 'approve' ? 'proposal_approved' : 'proposal_rejected', {
    proposalId: p.id,
    kind: p.kind,
    invoiceId: p.invoiceId,
    note,
    noteEdited: decision === 'approve' && note !== p.note,
  });
  return runView(await drive(claimed.run, actor, claimed.token, { proposalId: p.id, decision, note }), actor);
}

/** May `actor` see this run: the starter, an administrator, or someone a proposal of it waits for. */
const maySee = (run, actor) =>
  run.startedBy?.id === String(actor.id) || hasRole(actor, 'admin') || (run.proposals || []).some((p) => p.status === 'waiting' && hasRole(actor, ...p.roles));

export async function getRun(actor, runId) {
  requireActor(actor);
  const run = await OrchestratorRun.findById(String(runId)).lean();
  if (!run || !maySee(run, actor)) throw new HttpError(404, NOT_FOUND);
  return runView(run, actor);
}

/** The person's runs, newest first (an administrator: everyone's). */
export async function listRuns(actor, { limit = 30 } = {}) {
  requireActor(actor);
  const filter = hasRole(actor, 'admin') ? {} : { 'startedBy.id': String(actor.id) };
  const runs = await OrchestratorRun.find(filter)
    .sort({ createdAt: -1 })
    .limit(Math.min(100, Math.max(1, Number(limit) || 30)))
    .lean();
  return { runs: runs.map((r) => runView(r, actor)) };
}

/** Proposals waiting now for a decision this person may take, from anyone's runs. */
export async function waitingForMe(actor) {
  requireActor(actor);
  const roles = effectiveRoles(actor.roles);
  const runs = await OrchestratorRun.find({ status: 'waiting_for_person', 'pending.roles': { $in: roles } })
    .sort({ updatedAt: -1 })
    .limit(50)
    .lean();
  return {
    items: runs.map((r) => ({ runId: r._id, goal: r.goal, label: GOALS[r.goal]?.label || r.goal, startedBy: r.startedBy?.name, proposal: proposalView(r.pending, r, actor) })),
  };
}

/** The starter (or an administrator) stops a run that has not ended. */
export async function cancelRun(actor, runId) {
  requireActor(actor);
  const run = await OrchestratorRun.findById(String(runId)).lean();
  if (!run || (run.startedBy?.id !== String(actor.id) && !hasRole(actor, 'admin'))) throw new HttpError(404, NOT_FOUND);
  const done = await OrchestratorRun.findOneAndUpdate(
    { _id: run._id, status: { $in: ['running', 'waiting_for_person'] } },
    { $set: { status: 'cancelled', finishedAt: new Date(), leaseOwner: null, leaseUntil: null, pending: null } },
    { new: true },
  ).lean();
  if (!done) return runView(run, actor);
  await deleteCheckpoints(run._id);
  await audit(done, actor, 'run_cancelled');
  return runView(done, actor);
}
