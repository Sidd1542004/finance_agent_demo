// Automatic invoice ingestion: the administrator's controls, the OAuth
// callback and the scheduler's endpoint. See services/ingestion.js.
//
//   registerIngestionCron(router)        on the cron router (routes/cron.js), CRON_SECRET:
//     GET|POST /api/cron/ingest                 the scheduler
//   registerIngestionPublicRoutes(api)   before sign-in is required:
//     GET /ingestion/oauth/:provider/callback   the provider's redirect; checks the
//                                               signed-in administrator and the one-time state
//   registerIngestionRoutes(api, { work })      after sign-in, administrators only

import { inRequestDeadline } from '../llm/deadline.js';
import mongoose from 'mongoose';
import { requireRole } from '../auth/middleware.js';
import { hasRole } from '../auth/roles.js';
import { ingestion, ConnectError } from '../services/ingestion.js';
import { HttpError } from '../services/runs.js';

// Inside the request's deadline (llm/deadline.js), even after a body parser.
const wrap = (handler) => (req, res, next) => Promise.resolve(inRequestDeadline(req, () => handler(req, res, next))).catch(next);
const PROVIDERS = ['gmail', 'outlook'];

function providerParam(req) {
  const p = String(req.params.provider || '').toLowerCase();
  if (!PROVIDERS.includes(p)) throw new HttpError(404, 'Unknown mail provider.');
  return p;
}

// Behind the cron router's CRON_SECRET guard.
export function registerIngestionCron(router) {
  const tick = wrap(async (req, res) => {
    res.json(await ingestion().cronTick());
  });
  router.get('/ingest', tick);
  router.post('/ingest', tick);
}

export function registerIngestionPublicRoutes(api) {
  // The provider sends the administrator back here. A plain browser redirect
  // (GET), so it answers with a redirect to the dashboard, never with tokens.
  api.get(
    '/ingestion/oauth/:provider/callback',
    wrap(async (req, res) => {
      res.set('Cache-Control', 'no-store');
      res.set('Referrer-Policy', 'no-referrer'); // the code must not leak to another site
      const base = ingestion().redirectBase || '';
      const back = (query) => res.redirect(303, `${base}/?${new URLSearchParams(query)}`);
      let provider;
      try {
        provider = providerParam(req);
      } catch {
        return back({ ingestion: 'error', code: 'config' });
      }
      if (!req.user || req.user.mustChangePassword || !hasRole(req.user, 'admin')) return back({ ingestion: 'error', provider, code: 'signin' });
      try {
        await ingestion().completeConnect(provider, { code: req.query.code, state: req.query.state, error: req.query.error }, req.user);
        return back({ ingestion: 'connected', provider });
      } catch (err) {
        if (!(err instanceof ConnectError)) console.error(`Mailbox connection (${provider}) failed:`, err?.message || err);
        return back({ ingestion: 'error', provider, code: err instanceof ConnectError ? err.code : 'exchange' });
      }
    }),
  );
}

export function registerIngestionRoutes(api, { work }) {
  const admin = requireRole('admin');
  const reviewer = requireRole('reviewer');

  api.get(
    '/ingestion',
    admin,
    wrap(async (req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json(await ingestion().status());
    }),
  );

  // The mailboxes a reviewer can sync: provider, label, state and address only.
  api.get(
    '/ingestion/mailboxes',
    reviewer,
    wrap(async (req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json(await ingestion().mailboxes(req.user));
    }),
  );

  // ?provider=&status=&before=&limit=
  api.get(
    '/ingestion/items',
    admin,
    wrap(async (req, res) => {
      res.json(await ingestion().listItems(req.query));
    }),
  );

  // Starts the provider's sign-in: returns the URL the dashboard sends the administrator to.
  api.post(
    '/ingestion/:provider/connect',
    admin,
    wrap(async (req, res) => {
      res.json(await ingestion().startConnect(providerParam(req), req.user));
    }),
  );

  api.post(
    '/ingestion/:provider/disconnect',
    admin,
    wrap(async (req, res) => {
      res.json(await ingestion().disconnect(providerParam(req), req.user));
    }),
  );

  api.put(
    '/ingestion/:provider/enabled',
    admin,
    wrap(async (req, res) => {
      if (typeof req.body?.enabled !== 'boolean') throw new HttpError(400, 'Send { "enabled": true } or { "enabled": false }.');
      res.json(await ingestion().setEnabled(providerParam(req), req.body.enabled, req.user));
    }),
  );

  // "Sync inbox now": one sync at a time per mailbox; rate limited like other agent work.
  // Reviewers may run it too (Simple mode's "Check the mailbox now"); everything else here
  // (connecting, disconnecting, polling, retries, the status) stays with administrators.
  api.post(
    '/ingestion/:provider/sync',
    reviewer,
    work,
    wrap(async (req, res) => {
      res.json(await ingestion().sync(providerParam(req), { trigger: 'manual', user: req.user }));
    }),
  );

  api.post(
    '/ingestion/items/:id/retry',
    admin,
    work,
    wrap(async (req, res) => {
      if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, 'That ingestion record does not exist.');
      res.json(await ingestion().retry(req.params.id, req.user));
    }),
  );

  // "Import as invoice anyway" on a Not an invoice entry: reviewers and administrators.
  api.post(
    '/ingestion/items/:id/import-anyway',
    reviewer,
    wrap(async (req, res) => {
      if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, 'That import-log entry does not exist.');
      res.json(await ingestion().importAnyway(req.params.id, req.user));
    }),
  );

  // Clear an import-log entry (an email imported by mistake). Never deletes an invoice.
  api.delete(
    '/ingestion/items/:id',
    admin,
    wrap(async (req, res) => {
      if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, 'That import-log entry does not exist.');
      res.json(await ingestion().removeItem(req.params.id, req.user));
    }),
  );
}
