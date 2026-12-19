// Agent runs, Stage A: persistence (orchestrator/runs.js, checkpointer.js).
// A run's graph keeps its place in MongoDB between requests; a lease lets one
// request drive a run at a time; runs are started by signed-in people only.

import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startApp } from '../test-support/app.js';

const t = await startApp();
test.after(t.stop);

const { config } = await import('../src/config.js');
const { loadDemoMonth } = await import('../src/services/demo.js');
const { OrchestratorRun, AuditEvent } = await import('../src/models/index.js');
const { forgetRunGraphs, startRun } = await import('../src/orchestrator/runs.js');
const { CHECKPOINT_COLLECTIONS, CHECKPOINT_TTL_SECONDS } = await import('../src/orchestrator/checkpointer.js');
const { systemActor } = await import('../src/auth/roles.js');
const { DEMO_DATA_MODELS, resetEverything } = await import('../src/seed/seed.js');

await loadDemoMonth();
const reviewer = await t.signIn('reviewer');
const approver = await t.signIn('approver');
const payer = await t.signIn('payer');
const admin = await t.signIn('admin');

const checkpointsOf = (runId) => mongoose.connection.db.collection(CHECKPOINT_COLLECTIONS.checkpoints).countDocuments({ thread_id: runId });
/** The part of a run that must not depend on how it was split: the result and each step's node and words. */
const outcome = (run) => ({
  status: run.status,
  result: run.result,
  steps: run.steps.map((s) => [s.node, s.summary]),
  tools: run.toolCalls.map((c) => [c.tool, c.ok]),
  proposals: run.proposals.map((p) => [p.id, p.kind, p.invoiceId, p.status, p.why.text]),
  pending: run.pending?.id ?? null,
});
const withRunSeconds = async (seconds, fn) => {
  const before = config.orchestrator.runSeconds;
  config.orchestrator.runSeconds = seconds;
  try {
    return await fn();
  } finally {
    config.orchestrator.runSeconds = before;
  }
};
const start = (c, goal = 'prepare_decisions') => c.post('/api/orchestrator/runs', { goal });
const go = (c, id) => c.post(`/api/orchestrator/runs/${id}/continue`, {});

async function finishByContinuing(c, run) {
  let requests = 1;
  while (run.status === 'running') {
    const res = await go(c, run.id);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    run = res.data;
    requests += 1;
    assert.ok(requests < 100, 'the run ends');
  }
  return { run, requests };
}

let oneRequest;

test('a run in one request: the reviewer’s queue gathered with the read tools, step by step, up to the first proposal; recorded and audited', async () => {
  const res = await withRunSeconds(120, () => start(reviewer));
  assert.equal(res.status, 200, JSON.stringify(res.data));
  oneRequest = res.data;
  assert.equal(oneRequest.status, 'waiting_for_person', 'stops at the first proposal for a person');
  assert.equal(oneRequest.label, 'Prepare my decisions');
  assert.equal(oneRequest.startedBy.name, 'Rita Reviewer');
  assert.ok(oneRequest.proposals.length > 0, JSON.stringify(oneRequest.steps));
  assert.equal(oneRequest.steps[0].node, 'gather_queue');
  assert.deepEqual(
    oneRequest.steps.slice(-2).map((s) => s.node),
    ['propose', 'explain'],
  );
  assert.ok(oneRequest.toolCalls.length <= oneRequest.limits.toolCalls);
  assert.deepEqual(oneRequest.limits, { proposals: 10, modelCalls: 3, toolCalls: 30 });
  const actions = (await AuditEvent.find({ subjectKind: 'orchestrator', subjectId: oneRequest.id }).sort({ at: 1, _id: 1 }).lean()).map((e) => e.action);
  assert.equal(actions[0], 'run_started');
  assert.equal(actions.filter((a) => a === 'tool_called').length, oneRequest.toolCalls.length);
  assert.ok((await checkpointsOf(oneRequest.id)) > 0, 'a run waiting for a person keeps its place');
});

test('the same run split across many requests (one step each) gives the same result', async () => {
  const first = await withRunSeconds(0, () => start(reviewer));
  assert.equal(first.status, 200);
  assert.equal(first.data.status, 'running');
  assert.equal(first.data.steps.length, 1, 'one step in the first request');
  assert.ok((await checkpointsOf(first.data.id)) > 0, 'its place is kept in a checkpoint');
  const { run, requests } = await withRunSeconds(0, () => finishByContinuing(reviewer, first.data));
  assert.ok(requests >= 4, `${requests} requests`);
  assert.deepEqual(outcome(run), outcome(oneRequest));
});

test('a restart in the middle: the lease of the dead request expires, and the run goes on from its checkpoint', async () => {
  const first = await withRunSeconds(0, () => start(reviewer));
  const second = await withRunSeconds(0, () => go(reviewer, first.data.id));
  assert.equal(second.data.steps.length, 2);
  // The process dies while a request drives the run: its lease is still held.
  await OrchestratorRun.updateOne({ _id: first.data.id }, { $set: { leaseOwner: 'a-request-that-died', leaseUntil: new Date(Date.now() + 60_000) } });
  forgetRunGraphs(); // a new process: no compiled graph, no saver in memory
  assert.equal((await go(reviewer, first.data.id)).status, 409, 'not while the lease runs');
  await OrchestratorRun.updateOne({ _id: first.data.id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } });
  const third = await withRunSeconds(0, () => go(reviewer, first.data.id));
  assert.equal(third.status, 200, JSON.stringify(third.data));
  assert.equal(third.data.steps.length, 3, 'went on from the checkpoint, not from the start');
  const { run } = await withRunSeconds(0, () => finishByContinuing(reviewer, third.data));
  assert.deepEqual(outcome(run), outcome(oneRequest));
});

test('two continues at once: one drives the run, the other is refused; the step runs once', async () => {
  const first = await withRunSeconds(0, () => start(reviewer));
  const before = (await OrchestratorRun.findById(first.data.id).lean()).steps.length;
  const [a, b] = await withRunSeconds(0, () => Promise.all([go(reviewer, first.data.id), go(reviewer, first.data.id)]));
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.match((a.status === 409 ? a : b).data.error, /another request/);
  const after = await OrchestratorRun.findById(first.data.id).lean();
  assert.equal(after.steps.length, before + 1);
  assert.equal(after.leaseOwner, null, 'the lease is given back');
  await withRunSeconds(120, () => go(reviewer, first.data.id));
});

test('only signed-in people start runs, for goals their role allows; only the starter continues; never the scheduler', async () => {
  assert.equal((await t.client().post('/api/orchestrator/runs', { goal: 'prepare_decisions' })).status, 401);
  assert.equal((await reviewer.post('/api/orchestrator/runs', { goal: 'prepare_decisions' }, { csrf: false })).status, 403, 'CSRF');
  assert.equal((await start(reviewer, 'approve_everything')).status, 400);
  const refused = await start(payer);
  assert.equal(refused.status, 403);
  await assert.rejects(startRun(systemActor({ id: 'system:test', name: 'A script', roles: ['admin'] }), 'prepare_decisions'), (err) => err.status === 403);
  assert.ok(['waiting_for_person', 'completed'].includes((await withRunSeconds(120, () => start(approver))).data.status), 'approvers too');

  const mine = await withRunSeconds(0, () => start(reviewer));
  const id = mine.data.id;
  assert.equal((await go(approver, id)).status, 404, 'someone else’s run');
  assert.equal((await approver.get(`/api/orchestrator/runs/${id}`)).status, 404);
  assert.equal((await admin.get(`/api/orchestrator/runs/${id}`)).status, 200, 'an administrator may look');
  assert.ok((await reviewer.get('/api/orchestrator/runs')).data.runs.some((r) => r.id === id));
  assert.ok(!(await approver.get('/api/orchestrator/runs')).data.runs.some((r) => r.id === id));

  // The scheduler's tick neither starts nor drives a run, and there is no scheduler route for runs.
  const steps = (await OrchestratorRun.findById(id).lean()).steps.length;
  const runs = await OrchestratorRun.countDocuments();
  await t.client().get('/api/cron/tick', { headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` } });
  assert.equal((await OrchestratorRun.findById(id).lean()).steps.length, steps);
  assert.equal(await OrchestratorRun.countDocuments(), runs);
  assert.equal((await t.client().get('/api/cron/orchestrate', { headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` } })).status, 404);

  const cancelled = await reviewer.post(`/api/orchestrator/runs/${id}/cancel`, {});
  assert.equal(cancelled.data.status, 'cancelled');
  assert.equal(await checkpointsOf(id), 0, 'a cancelled run keeps no checkpoints');
  assert.equal((await go(reviewer, id)).data.status, 'cancelled', 'nothing more to do');
});

test('the checkpoint collections, their TTL for abandoned runs, and Reset', async () => {
  const names = (await mongoose.connection.db.listCollections().toArray()).map((c) => c.name);
  assert.ok(names.includes('orchestrator_checkpoints') && names.includes('orchestrator_checkpoint_writes'), names.join());
  for (const c of Object.values(CHECKPOINT_COLLECTIONS)) {
    const ttl = (await mongoose.connection.db.collection(c).indexes()).find((i) => i.expireAfterSeconds !== undefined);
    assert.deepEqual([ttl?.key, ttl?.expireAfterSeconds], [{ upserted_at: 1 }, CHECKPOINT_TTL_SECONDS], c);
  }
  assert.ok(DEMO_DATA_MODELS.includes(OrchestratorRun));
  // A run that ends keeps no checkpoints (the demo month has no approved invoice left to schedule).
  const ended = await withRunSeconds(120, () => start(payer, 'prepare_payment_run'));
  assert.equal(ended.data.status, 'completed', JSON.stringify(ended.data.steps));
  assert.equal(await checkpointsOf(ended.data.id), 0, 'a finished run keeps no checkpoints');
  const left = await withRunSeconds(0, () => start(reviewer));
  assert.ok((await checkpointsOf(left.data.id)) > 0);
  await resetEverything();
  assert.equal(await OrchestratorRun.countDocuments(), 0);
  assert.equal(await mongoose.connection.db.collection(CHECKPOINT_COLLECTIONS.checkpoints).countDocuments(), 0);
  assert.equal(await mongoose.connection.db.collection(CHECKPOINT_COLLECTIONS.writes).countDocuments(), 0);
});
