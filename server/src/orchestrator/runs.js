// Agent runs ("the agent proposes, people approve"; docs/agentic-analysis.md
// §10.3, Phases 3 to 5). A run is a LangGraph graph with a checkpoint in
// MongoDB (checkpointer.js) and an OrchestratorRun record (the app's own view).
//
// - Started only by a signed-in person, never by the scheduler or a script: the
//   actor must come from a session (actorOf(req)).
// - A run may span requests. Each request runs its graph one node at a time
//   (every node is a breakpoint), for up to ORCHESTRATOR_RUN_SECONDS and at
//   least one node, then stops between nodes; the next request ("continue")
//   goes on from the checkpoint, in this process or another one.
// - A lease on the record (leaseOwner, leaseUntil, like PaymentJob) lets one
//   request drive a run at a time; another gets 409. A lease left by a request
//   that died expires and the next continue takes the run over.
// - The tools run as the person driving the request; only the person who
//   started a run may continue it.
// - Audit (subject "orchestrator", id = run id): run_started, run_completed,
//   run_failed, run_cancelled, and each tool call (tools.js).

import { randomBytes } from 'node:crypto';
import { OrchestratorRun } from '../models/index.js';
import { config } from '../config.js';
import { hasRole } from '../auth/roles.js';
import { requireActor } from '../services/actor.js';
import { HttpError, recordAudit } from '../services/runs.js';
import { redactSecrets } from '../safeUri.js';
import { createToolContext } from './context.js';
import { checkpointer, deleteCheckpoints, forgetCheckpointer } from './checkpointer.js';
import { setRuntime, clearRuntime } from './graphState.js';
import { decisionsGraph } from './goalDecisions.js';

export const RUN_LIMITS = Object.freeze({ proposals: 10, modelCalls: 3, toolCalls: 30 });

// The goals a person can start, with the roles that may start them.
export const GOALS = Object.freeze({
  prepare_decisions: Object.freeze({ label: 'Prepare my decisions', roles: Object.freeze(['reviewer', 'approver']), graph: decisionsGraph }),
});

const NOT_FOUND = 'That agent run does not exist.';
const BUSY = 'This run is being worked on in another request. Try again in a moment.';
const ENDED = ['completed', 'failed', 'cancelled'];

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

// ---------- the record ----------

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

/** What a person sees of a run. */
export function runView(run) {
  return {
    id: run._id,
    goal: run.goal,
    label: GOALS[run.goal]?.label || run.goal,
    status: run.status,
    startedBy: { name: run.startedBy?.name || null },
    steps: (run.steps || []).map((s) => ({ node: s.node, summary: s.summary, ms: s.ms })),
    toolCalls: (run.toolCalls || []).map((t) => ({ tool: t.tool, ok: t.ok, ...(t.status ? { status: t.status } : {}), ms: t.ms })),
    llm: run.llm,
    limits: run.limits,
    pending: run.pending || null,
    proposals: run.proposals || [],
    result: run.result || null,
    error: run.error || null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    finishedAt: run.finishedAt || null,
  };
}

// ---------- driving a run ----------

const cfgOf = (runId) => ({ configurable: { thread_id: String(runId) }, recursionLimit: 500 });

/** The run's record, kept in step with its graph's state, while this request holds the lease. */
async function mirror(runId, token, values, set = {}) {
  const res = await OrchestratorRun.updateOne(
    { _id: runId, leaseOwner: token, status: 'running' },
    {
      $set: {
        steps: values.steps || [],
        toolCalls: values.toolCalls || [],
        llm: values.llm,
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
    { $set: { status, finishedAt: new Date(), leaseOwner: null, leaseUntil: null, ...set } },
    { new: true },
  ).lean();
  if (done) {
    if (ENDED.includes(status)) await deleteCheckpoints(run._id);
    await audit(done, actor, action, detail);
  }
  return done;
}

/**
 * Run the graph from where it stands, one node at a time, while this request
 * has time (at least one node), holding the lease `token`.
 */
async function drive(run, actor, token) {
  const graph = await graphFor(run.goal);
  const cfg = cfgOf(run._id);
  const deadline = Date.now() + config.orchestrator.runSeconds * 1000;
  setRuntime(run._id, { ctx: createToolContext({ actor, runId: run._id }), limits: run.limits });
  try {
    if (!run.graphStarted) {
      await graph.invoke({ goal: run.goal }, cfg); // stops before the first node
      await OrchestratorRun.updateOne({ _id: run._id, leaseOwner: token }, { $set: { graphStarted: true } });
    }
    let state;
    let ran = 0;
    for (;;) {
      await graph.invoke(null, cfg); // one node
      ran += 1;
      state = await graph.getState(cfg);
      if (!state.next.length) break;
      if (!(await mirror(run._id, token, state.values))) return OrchestratorRun.findById(run._id).lean(); // the lease was lost, or the run cancelled
      if (Date.now() >= deadline && ran >= 1) break;
    }
    if (!state.next.length) {
      const done = await finish(
        run,
        token,
        actor,
        'completed',
        { steps: state.values.steps, toolCalls: state.values.toolCalls, llm: state.values.llm, result: state.values.summary },
        'run_completed',
        {
          steps: state.values.steps.length,
          toolCalls: state.values.toolCalls.length,
        },
      );
      return done || OrchestratorRun.findById(run._id).lean();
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
      limits: { ...RUN_LIMITS },
      leaseOwner: token,
      leaseUntil: new Date(Date.now() + leaseMs()),
    })
  ).toObject();
  await audit(run, actor, 'run_started', { goal });
  return runView(await drive(run, actor, token));
}

/** The starter goes on with a run that has more to do. Another request driving it: 409. */
export async function continueRun(actor, runId) {
  requireActor(actor);
  const run = await OrchestratorRun.findById(String(runId)).lean();
  if (!run || run.startedBy?.id !== String(actor.id)) throw new HttpError(404, NOT_FOUND);
  if (run.status !== 'running') return runView(run);
  const token = randomBytes(16).toString('hex');
  const now = new Date();
  const claimed = await OrchestratorRun.findOneAndUpdate(
    { _id: run._id, status: 'running', $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }] },
    { $set: { leaseOwner: token, leaseUntil: new Date(now.getTime() + leaseMs()) } },
    { new: true },
  ).lean();
  if (!claimed) throw new HttpError(409, BUSY);
  return runView(await drive(claimed, actor, token));
}

/** One run: its starter, or an administrator. */
export async function getRun(actor, runId) {
  requireActor(actor);
  const run = await OrchestratorRun.findById(String(runId)).lean();
  if (!run || (run.startedBy?.id !== String(actor.id) && !hasRole(actor, 'admin'))) throw new HttpError(404, NOT_FOUND);
  return runView(run);
}

/** The person's runs, newest first (an administrator: everyone's). */
export async function listRuns(actor, { limit = 30 } = {}) {
  requireActor(actor);
  const filter = hasRole(actor, 'admin') ? {} : { 'startedBy.id': String(actor.id) };
  const runs = await OrchestratorRun.find(filter)
    .sort({ createdAt: -1 })
    .limit(Math.min(100, Math.max(1, Number(limit) || 30)))
    .lean();
  return { runs: runs.map(runView) };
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
  if (!done) return runView(run);
  await deleteCheckpoints(run._id);
  await audit(done, actor, 'run_cancelled');
  return runView(done);
}
