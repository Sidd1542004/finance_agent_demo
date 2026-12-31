// Payments, the cron tick, payment notices and the simulated bank.
//
//   registerPaymentCron(router)       on the cron router (routes/cron.js): CRON_SECRET only
//   registerPaymentRoutes(api)        after sign-in
//   registerAdminPaymentRoutes(r)     on the admin router (admin role)

import { requireRole, actorOf } from '../auth/middleware.js';
import { HttpError, recordAudit } from '../services/runs.js';
import { transactionFor, noticeFor } from '../services/bankViews.js';
import { listPayments, getPayment } from '../services/listings.js';
import { simBank, paymentExecutor, paymentNotices, emailDelivery } from '../services/paymentSystem.js';
import { paymentCalendar } from '../services/invoices.js';
import { SimBankError, SCENARIOS } from '../bank/simBank.js';
import { tick as automationTick } from '../services/automation.js';
import { workQueue } from '../services/reread.js';

const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

// Simulated bank refusals become ordinary HTTP errors.
const bankCall = async (fn) => {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SimBankError) throw new HttpError(err.status, err.message, { code: err.code });
    throw err;
  }
};

// On the cron router (routes/cron.js), behind its CRON_SECRET guard: /api/cron/tick.
export function registerPaymentCron(router) {
  // Called every few minutes by an external scheduler (or Vercel Cron, daily on Hobby).
  // The same tick sends the agent's reminders to suppliers who have not replied (services/automation.js).
  // A failure there never stops the payments.
  const tick = wrap(async (req, res) => {
    const payments = await paymentExecutor.tick({ trigger: 'cron' });
    let automation;
    try {
      automation = await automationTick();
    } catch (err) {
      automation = { error: String(err?.message || err).slice(0, 300) };
    }
    // Invoices waiting for the AI reader, or for the agent's next step: some now, inside this request.
    const queue = await workQueue({ max: 5, forMs: 40000 }).catch((err) => ({ error: String(err?.message || err).slice(0, 300) }));
    res.json({ ...payments, automation, queue });
  });
  router.get('/tick', tick);
  router.post('/tick', tick);
}

export function registerPaymentRoutes(api) {
  // ?status=queued|processing|paid|failed|cancelled|on_hold (several comma-separated). See services/listings.js.
  api.get(
    '/payments',
    wrap(async (req, res) => {
      res.json(await listPayments(actorOf(req), req.query));
    }),
  );

  // Bank details masked, or hidden from reviewers.
  api.get(
    '/payments/:id',
    wrap(async (req, res) => {
      res.json(await getPayment(actorOf(req), req.params.id));
    }),
  );

  // The rules a payment date must follow, for the scheduling form.
  api.get('/payment-calendar', (req, res) => {
    const c = paymentCalendar;
    const today = new Date().toISOString().slice(0, 10);
    const upcoming = Object.entries(c.holidays)
      .filter(([d]) => d >= today)
      .slice(0, 8)
      .map(([date, name]) => ({ date, name }));
    res.json({ timeZone: c.timeZone, cutoff: c.cutoff, defaultTime: c.defaultTime, businessDays: c.businessDays, upcomingHolidays: upcoming, nextSlot: c.nextSlot(new Date()) });
  });

  // ----- notices to suppliers (drafts; an approver or administrator approves each one) -----
  // Payers and reviewers draft them; reviewers see them with the bank details redacted.

  api.get(
    '/payment-notices',
    wrap(async (req, res) => {
      const status = ['draft', 'sent', 'discarded'].includes(req.query.status) ? req.query.status : undefined;
      res.json({ items: (await paymentNotices.list({ status })).map((n) => noticeFor(n, req.user)), delivery: emailDelivery.describe() });
    }),
  );

  api.post(
    '/payments/:id/notices',
    requireRole('payer', 'reviewer'),
    wrap(async (req, res) => {
      const { message, created } = await paymentNotices.draft(req.params.id, req.body?.kind, req.user);
      res.status(created ? 201 : 200).json({ message: noticeFor(message, req.user), created });
    }),
  );

  api.post(
    '/payment-notices/:id/send',
    requireRole('approver', 'admin'),
    wrap(async (req, res) => {
      res.json({ message: noticeFor(await paymentNotices.approveAndSend(req.params.id, req.user), req.user) });
    }),
  );

  api.post(
    '/payment-notices/:id/discard',
    requireRole('payer', 'reviewer', 'approver'),
    wrap(async (req, res) => {
      res.json({ message: noticeFor(await paymentNotices.discard(req.params.id, req.user, req.body?.note), req.user) });
    }),
  );

  // ----- the simulated bank (read: payers, approvers, admins) -----

  const bankReader = requireRole('payer', 'approver', 'admin');

  api.get(
    '/sim-bank/account',
    bankReader,
    wrap(async (req, res) => {
      res.json(await simBank.accountView());
    }),
  );

  api.get(
    '/sim-bank/transactions',
    bankReader,
    wrap(async (req, res) => {
      res.json({ items: (await simBank.listTransactions({ limit: Number(req.query.limit) || 100 })).map((t) => transactionFor(t, req.user)), simulated: true });
    }),
  );

  api.get(
    '/sim-bank/transactions/:ref',
    bankReader,
    wrap(async (req, res) => {
      const t = await simBank.getTransaction(req.params.ref);
      if (!t) throw new HttpError(404, 'No simulated transaction with that reference.');
      res.json(transactionFor(t, req.user));
    }),
  );

  // A statement of settled simulated payments, for the bank reconciliation screen.
  api.get(
    '/sim-bank/statement.csv',
    requireRole('payer', 'admin'),
    wrap(async (req, res) => {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="simulated-bank-statement.csv"');
      res.send(await simBank.statementCsv());
    }),
  );

  // Submit an instruction straight to the simulated bank (admin testing only).
  // The payment workflow never uses this route: it calls the adapter directly.
  api.post(
    '/sim-bank/payments',
    requireRole('admin'),
    wrap(async (req, res) => {
      const key = req.get('Idempotency-Key');
      if (!key) throw new HttpError(400, 'Send an Idempotency-Key header.');
      const t = await bankCall(() => simBank.submitPayment({ ...(req.body || {}), idempotencyKey: key }));
      res.status(t.duplicate ? 200 : 201).json(t);
    }),
  );
}

export function registerAdminPaymentRoutes(router) {
  // The same tick as the scheduler, on demand (demos and testing).
  router.post(
    '/run-due',
    wrap(async (req, res) => {
      const metrics = await paymentExecutor.tick({ trigger: 'manual' });
      await recordAudit({
        subjectKind: 'system',
        subjectId: 'payment-scheduler',
        actor: req.user.name,
        actorId: req.user.id,
        action: 'run_due_payments',
        detail: `Submitted ${metrics.jobs.submitted}, completed ${metrics.payments.completed}, failed ${metrics.payments.failed + metrics.jobs.rejected}. Simulated.`,
      });
      res.json(metrics);
    }),
  );

  router.get(
    '/sim-bank',
    wrap(async (req, res) => {
      res.json({ account: await simBank.accountView(), scenarios: await simBank.listScenarios(), scenarioNames: SCENARIOS, delivery: emailDelivery.describe(), simulated: true });
    }),
  );

  router.put(
    '/sim-bank/balance',
    wrap(async (req, res) => {
      const before = await simBank.accountView();
      const account = await bankCall(() => simBank.setBalance(req.body?.balance));
      await recordAudit({
        subjectKind: 'sim_bank',
        subjectId: account.id,
        actor: req.user.name,
        actorId: req.user.id,
        action: 'balance_set',
        from: String(before.balance),
        to: String(account.balance),
        detail: 'Simulated balance.',
      });
      res.json(account);
    }),
  );

  router.put(
    '/sim-bank/scenarios/:abn',
    wrap(async (req, res) => {
      const abn = String(req.params.abn).replace(/\D/g, '');
      const before = await simBank.scenarioFor(abn);
      const result = await bankCall(() => simBank.setScenario(abn, req.body?.scenario, req.user));
      await recordAudit({
        subjectKind: 'sim_bank',
        subjectId: abn,
        actor: req.user.name,
        actorId: req.user.id,
        action: 'scenario_set',
        from: before,
        to: result.scenario,
        detail: 'Simulated bank test scenario for this supplier.',
      });
      res.json(result);
    }),
  );
}
