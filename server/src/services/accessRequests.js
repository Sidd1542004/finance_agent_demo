// "Request access" on the sign-in page. A person leaves their name, work email and an
// optional note; that is a pending request, with no account and no role. An
// administrator (Full view > Admin > Users) approves it, choosing the roles and an initial
// temporary password (changed at first sign-in, expiring after 72 hours unused), which creates
// the account through the usual createUser (so the same rules for
// emails, passwords and roles apply); or declines it. On approval the person is emailed
// (the simulated outbox outside production). The email never contains the password: the
// administrator gives it to them another way. Every step is in the audit log.
//
// The public request never says whether the email already has an account or a pending
// request: the answer is the same either way, so the form cannot be used to find out who
// works here. The route is rate limited (routes/auth.js).

import mongoose from 'mongoose';
import { AccessRequest, OutboxMessage, User, ROLES } from '../models/index.js';
import { config } from '../config.js';
import { HttpError, recordAudit } from './runs.js';
import { requireActor } from './actor.js';
import { createUser, TEMPORARY_PASSWORD_HOURS } from './users.js';
import { emailDelivery } from './paymentSystem.js';

export const REQUEST_RECEIVED = 'Thanks. An administrator will look at your request. You will get an email when it is approved.';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const clean = (v, max) =>
  String(v ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);

const view = (r) => ({
  id: String(r._id),
  name: r.name,
  email: r.email,
  note: r.note || '',
  status: r.status,
  requestedAt: r.createdAt,
  decidedBy: r.decidedBy?.name || null,
  decidedAt: r.decidedAt || null,
  roles: r.roles || [],
  reason: r.reason || null,
});

/** POST /api/auth/access-requests (signed out): { name, email, note? }. The same answer whether or not anything was stored. */
export async function requestAccess(body = {}) {
  const name = clean(body.name, 100);
  const email = clean(body.email, 254).toLowerCase();
  const note = clean(body.note, 500);
  if (name.length < 2) throw new HttpError(400, 'Enter your name.');
  if (!EMAIL.test(email)) throw new HttpError(400, 'Enter your work email address.');
  const [user, pending] = await Promise.all([User.exists({ email }), AccessRequest.exists({ email, status: 'pending' })]);
  if (!user && !pending) {
    const r = await AccessRequest.create({ name, email, note });
    await recordAudit({
      subjectKind: 'user',
      subjectId: `access-request:${r._id}`,
      actor: name,
      actorId: null,
      action: 'access_requested',
      detail: `${name} <${email}> asked for access.${note ? ` Note: ${note}` : ''}`,
    });
  } else {
    // Recorded for administrators, but the person is told the same as anyone else.
    await recordAudit({
      subjectKind: 'user',
      subjectId: `access-request:${email}`,
      actor: name,
      actorId: null,
      action: 'access_request_repeated',
      detail: `${email} asked again (${user ? 'already has an account' : 'a request is already pending'}).`,
    });
  }
  return { ok: true, message: REQUEST_RECEIVED };
}

/** GET /api/admin/access-requests: pending first, then the latest decided ones. */
export async function listAccessRequests(actor) {
  requireActor(actor, 'admin');
  const [pending, decided] = await Promise.all([
    AccessRequest.find({ status: 'pending' }).sort({ createdAt: 1 }).limit(200).lean(),
    AccessRequest.find({ status: { $ne: 'pending' } })
      .sort({ decidedAt: -1 })
      .limit(20)
      .lean(),
  ]);
  return { pending: pending.map(view), decided: decided.map(view), roles: ROLES };
}

const known = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'That access request no longer exists.');
};

async function claim(id, to, set, actor) {
  const decidedBy = { id: String(actor.id), name: actor.name };
  const r = await AccessRequest.findOneAndUpdate({ _id: id, status: 'pending' }, { $set: { status: to, decidedBy, decidedAt: new Date(), ...set } }, { new: true }).lean();
  if (r) return r;
  const now = await AccessRequest.findById(id).lean();
  if (!now) throw new HttpError(404, 'That access request no longer exists.');
  throw new HttpError(409, `That request was already ${now.status} by ${now.decidedBy?.name || 'someone else'}.`);
}

/**
 * POST /api/admin/access-requests/:id/approve: { roles: [..], password }. Creates the account
 * (createUser checks the email, the password and the roles), then marks the request approved
 * and emails the person. Nothing is approved if the account cannot be made.
 */
export async function approveAccessRequest(id, body = {}, actor) {
  requireActor(actor, 'admin');
  known(id);
  const roles = Array.isArray(body.roles) ? [...new Set(body.roles)] : [];
  if (!roles.length) throw new HttpError(400, 'Choose at least one role for this person.');
  const r = await AccessRequest.findById(id).lean();
  if (!r) throw new HttpError(404, 'That access request no longer exists.');
  if (r.status !== 'pending') throw new HttpError(409, `That request was already ${r.status} by ${r.decidedBy?.name || 'someone else'}.`);
  const user = await createUser({ email: r.email, name: r.name, password: body.password, roles, temporary: true }, actor);
  const done = await claim(id, 'approved', { roles, userId: String(user.id) }, actor).catch(async (err) => {
    await User.deleteOne({ _id: user.id, email: r.email }); // someone else decided first: no second account
    throw err;
  });
  await recordAudit({
    subjectKind: 'user',
    subjectId: String(user.id),
    actor: actor.name,
    actorId: actor.id,
    action: 'access_approved',
    detail: `Access request from ${r.name} <${r.email}> approved with roles ${roles.join(', ')}.`,
  });
  const email = await tellApproved(done, actor);
  return { request: view(done), user, email };
}

/** POST /api/admin/access-requests/:id/decline: { reason? }. No account is made; the person is not emailed. */
export async function declineAccessRequest(id, body = {}, actor) {
  requireActor(actor, 'admin');
  known(id);
  const reason = clean(body.reason, 500);
  const done = await claim(id, 'declined', reason ? { reason } : {}, actor);
  await recordAudit({
    subjectKind: 'user',
    subjectId: `access-request:${done._id}`,
    actor: actor.name,
    actorId: actor.id,
    action: 'access_declined',
    detail: `Access request from ${done.name} <${done.email}> declined.${reason ? ` Reason: ${reason}` : ''}`,
  });
  return { request: view(done) };
}

/** The approval email: who approved, the roles, where to sign in. Never the password. */
async function tellApproved(r, actor) {
  const subject = 'Your access to Profitis was approved';
  const text = [
    `Hello ${r.name},`,
    '',
    `${actor.name} approved your request for access to Profitis (Finance Operations Agent), with the role${r.roles.length === 1 ? '' : 's'} ${r.roles.join(', ')}.`,
    'Sign in with this email address. Your administrator will give you a temporary first password separately: it is never sent by email.',
    `At your first sign-in you choose your own password. The temporary one stops working after ${TEMPORARY_PASSWORD_HOURS} hours if it is not used; your administrator can then set a new one.`,
    '',
    ...(config.companyName ? [config.companyName] : []),
  ].join('\n');
  let message;
  try {
    message = await OutboxMessage.create({
      kind: 'access_approved',
      dedupKey: `access-approved:${r._id}`,
      to: r.email,
      subject,
      body: text,
      status: 'sending',
      sentBy: actor.name,
      sentById: String(actor.id),
    });
  } catch (err) {
    if (err?.code === 11000) return { status: 'already_sent' };
    throw err;
  }
  try {
    const delivery = await emailDelivery.deliver({ to: r.email, subject, text });
    await OutboxMessage.updateOne({ _id: message._id }, { $set: { status: 'sent', sentAt: new Date(), delivery } });
    await recordAudit({
      subjectKind: 'user',
      subjectId: r.userId,
      actor: actor.name,
      actorId: actor.id,
      action: 'access_approved_emailed',
      detail: `Told ${r.email} (${delivery.mode}).`,
    });
    return { status: 'sent', mode: delivery.mode };
  } catch (err) {
    await OutboxMessage.updateOne({ _id: message._id }, { $set: { status: 'held', delivery: { error: String(err?.message || err).slice(0, 300) } } });
    return { status: 'held', error: String(err?.message || err).slice(0, 300) };
  }
}
