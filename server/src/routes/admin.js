// Administration: user accounts and roles. Mounted at /api/admin, admin role only.
// (The agent's policy is in routes/settings.js.)
// (Simulated bank settings and "Run due payments now" are added by the
// payment routes; see registerAdminPaymentRoutes in routes/payments.js.)

import { Router } from 'express';
import { requireRole } from '../auth/middleware.js';
import { createUser, listUsers, updateUser, resetPassword } from '../services/users.js';
import { ROLES } from '../models/index.js';
import { listAccessRequests, approveAccessRequest, declineAccessRequest } from '../services/accessRequests.js';

const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

export function createAdminRouter() {
  const router = Router();
  router.use(requireRole('admin'));

  router.get(
    '/users',
    wrap(async (req, res) => {
      res.json({ items: await listUsers(), roles: ROLES });
    }),
  );

  router.post(
    '/users',
    wrap(async (req, res) => {
      const { email, name, password, roles } = req.body || {};
      // Always temporary: the person chooses their own password at first sign-in (only the create-admin script makes a lasting one).
      res.status(201).json(await createUser({ email, name, password, roles: roles || [], temporary: true }, req.user));
    }),
  );

  router.patch(
    '/users/:id',
    wrap(async (req, res) => {
      const { name, roles, active } = req.body || {};
      res.json(await updateUser(req.params.id, { name, roles, active }, req.user));
    }),
  );

  // Requests from the sign-in page's "Request access".
  router.get(
    '/access-requests',
    wrap(async (req, res) => {
      res.json(await listAccessRequests(req.user));
    }),
  );
  router.post(
    '/access-requests/:id/approve',
    wrap(async (req, res) => {
      res.json(await approveAccessRequest(req.params.id, req.body || {}, req.user));
    }),
  );
  router.post(
    '/access-requests/:id/decline',
    wrap(async (req, res) => {
      res.json(await declineAccessRequest(req.params.id, req.body || {}, req.user));
    }),
  );

  router.post(
    '/users/:id/password',
    wrap(async (req, res) => {
      await resetPassword(req.params.id, req.body?.password, req.user);
      res.json({ ok: true });
    }),
  );

  return router;
}
