// The assistant's routes (docs/phase2-design.md §6). Mounted after sign-in and
// requireAnyRole (routes/api.js), so every request has a signed-in person with
// a role; POST and DELETE also pass the app's CSRF check (app.js csrfGuard).
//
//   POST   /api/orchestrator/ask            { question, threadId? } or { threadId, choice }
//   GET    /api/orchestrator/threads/:id    the person's own thread: intents and record ids
//   DELETE /api/orchestrator/threads/:id
//
// The actor is actorOf(req) only (ask.js parseAskBody removes any actor, role
// or user field from the body). A question has its own budget
// (ORCHESTRATOR_BUDGET_SECONDS, 30 s) inside the request's. The pipeline is
// loaded on first use, so other endpoints' cold starts do not evaluate it.

import { actorOf } from '../auth/middleware.js';
import { hasRole } from '../auth/roles.js';
import { config } from '../config.js';
import { inRequestDeadline, withDeadline } from '../llm/deadline.js';
import { HttpError } from '../services/runs.js';
import { redactSecrets } from '../safeUri.js';

const GONE = 'That conversation has ended or does not exist.';
const loadPipeline = () => import('../orchestrator/ask.js');
const loadThreads = () => import('../orchestrator/threads.js');

// Our message for a refusal; a plain line for anything unexpected, with the details in the server log only.
function send(res, err) {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  console.error(`Assistant request failed: ${redactSecrets(err?.message ?? String(err))}`);
  return res.status(500).json({ error: 'Your question could not be answered just now.' });
}

// Agent runs (orchestrator/runs.js): started and continued by a signed-in person only.
//   POST /api/orchestrator/runs                { goal }
//   GET  /api/orchestrator/runs                the person's runs (an administrator: everyone's)
//   GET  /api/orchestrator/runs/:id
//   POST /api/orchestrator/runs/:id/continue   the starter; 409 while another request drives it
//   POST /api/orchestrator/runs/:id/cancel
const loadRuns = () => import('../orchestrator/runs.js');
const RUN_FAILED = 'The agent run could not go on just now.';

function sendRun(res, err) {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  console.error(`Agent run request failed: ${redactSecrets(err?.message ?? String(err))}`);
  return res.status(500).json({ error: RUN_FAILED });
}

function registerRunRoutes(api, { work }) {
  const handle = (fn) => (req, res) =>
    inRequestDeadline(req, async () => {
      res.set('Cache-Control', 'no-store');
      try {
        res.json(await fn(await loadRuns(), actorOf(req), req));
      } catch (err) {
        sendRun(res, err);
      }
    });
  api.post(
    '/orchestrator/runs',
    work,
    handle((runs, actor, req) => runs.startRun(actor, String(req.body?.goal ?? ''))),
  );
  api.get(
    '/orchestrator/runs',
    handle((runs, actor, req) => runs.listRuns(actor, { limit: req.query.limit })),
  );
  api.get(
    '/orchestrator/runs/:id',
    handle((runs, actor, req) => runs.getRun(actor, req.params.id)),
  );
  api.post(
    '/orchestrator/runs/:id/continue',
    work,
    handle((runs, actor, req) => runs.continueRun(actor, req.params.id)),
  );
  api.post(
    '/orchestrator/runs/:id/cancel',
    handle((runs, actor, req) => runs.cancelRun(actor, req.params.id)),
  );
  // A person answers the proposal waiting in a run: { decision: approve | reject, note }.
  // The route checks the proposal's role here; the service checks it again.
  api.post(
    '/orchestrator/runs/:id/proposals/:proposalId',
    work,
    handle(async (runs, actor, req) => {
      const roles = await runs.proposalRoles(req.params.id, req.params.proposalId);
      if (roles && !hasRole(req.user, ...roles)) throw new HttpError(403, `This needs the ${roles.join(' or ')} role.`);
      return runs.decideProposal(actor, req.params.id, req.params.proposalId, { decision: req.body?.decision, note: req.body?.note });
    }),
  );
  // Proposals from anyone's runs waiting now for a decision this person may take.
  api.get(
    '/orchestrator/proposals',
    handle((runs, actor) => runs.waitingForMe(actor)),
  );
}

export function registerOrchestratorRoutes(api, { work }) {
  registerRunRoutes(api, { work });
  api.post('/orchestrator/ask', work, (req, res) =>
    inRequestDeadline(req, async () => {
      res.set('Cache-Control', 'no-store');
      try {
        const { ask, parseAskBody } = await loadPipeline();
        const body = parseAskBody(req.body);
        res.json(await withDeadline(Date.now() + config.orchestrator.budgetSeconds * 1000, () => ask({ actor: actorOf(req), ...body })));
      } catch (err) {
        send(res, err);
      }
    }),
  );

  api.get('/orchestrator/threads/:id', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const { loadThread, threadView } = await loadThreads();
      const thread = await loadThread(actorOf(req), req.params.id);
      if (!thread) throw new HttpError(404, GONE);
      res.json(threadView(thread));
    } catch (err) {
      send(res, err);
    }
  });

  api.delete('/orchestrator/threads/:id', async (req, res) => {
    try {
      const { deleteThread } = await loadThreads();
      if (!(await deleteThread(actorOf(req), req.params.id))) throw new HttpError(404, GONE);
      res.status(204).end();
    } catch (err) {
      send(res, err);
    }
  });
}
