// The agent's adjustable policy: the Settings screen's three sliders and its switches
// (the delivery slip rule, and the agent's five automations).
//
// ONE PolicySettings document in MongoDB (_id 'policy'). The environment's
// values (MATCH_THRESHOLD, PRICE_TOLERANCE_PCT, MIN_CONFIDENCE) are only the
// initial defaults, used to create it the first time it is read. After that
// only an administrator changes it, with a reason, and only from the version
// they looked at (compare-and-set on `version`: someone else's save first is a
// 409). Every change is in the audit log (subject 'settings').
//
// The values are laid over config.policy, the one object every agent and rule
// reads, so there is no second copy of the policy. Each warm instance re-reads
// the document when its copy is older than REFRESH_MS (refreshPolicy, from
// app.js); the instance that saved applies it at once. Invoices processed (or
// processed again) after a save use the new values; existing invoices are not
// re-evaluated. Each invoice run keeps a snapshot of the values and the version
// it was checked against (policySnapshot, services/invoices.js).
//
// None of these values approves anything, and none can switch off a mandatory
// check: ai_reader_unavailable, duplicates, arithmetic and the rest still block.
// The one switch, requireDeliverySlip, only decides whether goods with no
// delivery slip block approval; off, they are still marked as not checked.

import { config } from '../config.js';
import { PolicySettings, ROLES } from '../models/index.js';
import { HttpError, recordAudit } from './runs.js';
import { requireActor } from './actor.js';
import { hasRole } from '../auth/roles.js';
import { sampleLedger } from '../integrations/sampleLedger.js';

export const POLICY_ID = 'policy';
export const REFRESH_MS = 5000;

// The first three are percentages (confidenceFloor 99 is config.policy.minConfidence 0.99);
// requireDeliverySlip is a switch (type 'switch'), on by default.
export const POLICY_FIELDS = Object.freeze([
  {
    key: 'matchThreshold',
    label: 'Match score for approval review',
    help: 'An invoice that scores below this goes to a person (On Hold). At or above it, it is only eligible for a person to approve.',
    min: 85,
    max: 100,
    step: 1,
  },
  {
    key: 'priceTolerancePct',
    label: 'Unit price may differ from the purchase order by',
    help: 'A larger difference from the purchase order price fails the price check and holds the invoice.',
    min: 0,
    max: 10,
    step: 0.5,
  },
  {
    key: 'confidenceFloor',
    label: 'Minimum invoice reading confidence',
    help: 'An invoice read with less confidence than this goes to Needs Review.',
    min: 50,
    max: 100,
    step: 1,
  },
  {
    key: 'slipRecorderRoles',
    type: 'roles',
    options: ROLES,
    label: 'Who may record a delivery slip in the app',
    help: 'Only these roles see "Record the delivery slip" on an invoice, and the slip itself (PDF, JPG or PNG) must be attached. Administrators always may. The invoice then shows who recorded it and when, with the file.',
  },
  {
    key: 'requireDeliverySlip',
    type: 'switch',
    label: 'Require delivery slip for goods',
    help: 'On: goods invoiced against a purchase order with no delivery slip (goods receipt) go to Needs Review and cannot be approved. Off: they are only marked as not checked. Service lines never need one.',
  },
  // What the agent does on its own (services/automation.js). Each is recorded in the audit
  // trail as done by "Agent" and shown on the invoice. None of them approves anything.
  {
    key: 'autoSchedulePayments',
    type: 'switch',
    group: 'automation',
    label: 'Schedule payments after approval',
    help: 'On: when an invoice is approved, the agent schedules its payment by EFT for the next payment slot, if the supplier’s bank details are verified and the account has the cash after everything already scheduled. Otherwise it lists the invoice under "Payments the agent couldn’t schedule". A payer can cancel or reschedule it until the bank run sends it.',
  },
  {
    key: 'autoScheduleMaxAmount',
    type: 'amount',
    unit: 'AUD',
    group: 'automation',
    label: 'Largest payment the agent schedules on its own',
    help: 'An approved invoice above this amount is not scheduled by the agent: it goes to the payer’s "Payments to schedule" with the reason "Above the automatic payment limit". At or below it, the agent schedules it as above.',
    min: 0,
    max: 1000000,
    step: 0.01,
  },
  {
    key: 'autoRejectDuplicates',
    type: 'switch',
    group: 'automation',
    label: 'Reject duplicates',
    help: 'On: an invoice with the same supplier and invoice number, or the same document, as one already received (and not rejected or cancelled) is rejected, with a link to the original. Other look-alikes still wait for a person.',
  },
  {
    key: 'autoSupplierQueries',
    type: 'switch',
    group: 'automation',
    label: 'Email the supplier about problems',
    help: 'On: for wrong GST, billing more than delivered, a price above the order, or a delivery slip already billed by another invoice, the agent emails the supplier at the address on file, puts the invoice on hold, and sends one reminder after 5 business days. With no reply after that, a person takes over.',
  },
  {
    key: 'autoRecheck',
    type: 'switch',
    group: 'automation',
    label: 'Re-check when a delivery slip or purchase order arrives',
    help: 'On: when a delivery slip or purchase order is recorded, the agent checks the waiting invoices for it again. If every check passes, the invoice becomes ready to approve (never approved).',
  },
  {
    key: 'autoRejectUnmatched',
    type: 'switch',
    group: 'automation',
    label: 'Reject invoices with no known supplier and no purchase order',
    help: 'On: such an invoice is rejected. If it came by email, the sender gets one short reply (at most one a day) asking them to resend it quoting the purchase order number. An administrator can reopen it.',
  },
]);
/** May this person record a delivery slip in the app (slipRecorderRoles; administrators hold every role)? */
export const maySlipRecord = (actor) => Boolean(actor) && hasRole(actor, ...(config.policy.slipRecorderRoles?.length ? config.policy.slipRecorderRoles : ['admin']));

/** The agent's on/off automations (not its payment limit). */
export const AUTOMATION_KEYS = Object.freeze(POLICY_FIELDS.filter((f) => f.group === 'automation' && f.type === 'switch').map((f) => f.key));
const KEYS = POLICY_FIELDS.map((f) => f.key);
const byKey = Object.fromEntries(POLICY_FIELDS.map((f) => [f.key, f]));

const decimals = (step) => (String(step).split('.')[1] || '').length;
const roundTo = (value, step) => Number(value.toFixed(decimals(step)));
const clampTo = (f, v) => roundTo(Math.min(f.max, Math.max(f.min, Math.round(v / f.step) * f.step)), f.step);

// The environment's values, as the initial defaults (kept inside the limits).
const ENV_DEFAULTS = Object.freeze({
  matchThreshold: clampTo(byKey.matchThreshold, config.policy.matchThreshold),
  priceTolerancePct: clampTo(byKey.priceTolerancePct, config.policy.priceTolerancePct),
  confidenceFloor: clampTo(byKey.confidenceFloor, config.policy.minConfidence * 100),
  requireDeliverySlip: config.policy.requireDeliverySlip !== false,
  ...Object.fromEntries(['autoSchedulePayments', 'autoRejectDuplicates', 'autoSupplierQueries', 'autoRecheck', 'autoRejectUnmatched'].map((k) => [k, config.policy[k] !== false])),
  autoScheduleMaxAmount: clampTo(byKey.autoScheduleMaxAmount, Number.isFinite(config.policy.autoScheduleMaxAmount) ? config.policy.autoScheduleMaxAmount : 5000),
  slipRecorderRoles: normaliseRoles(config.policy.slipRecorderRoles, ['admin']),
});
export const policyDefaults = () => ({ ...ENV_DEFAULTS });

/** Why one value is not acceptable, or null. */
export function valueProblem(key, value) {
  const f = byKey[key];
  if (!f) return `"${key}" is not a policy setting.`;
  if (f.type === 'switch') return typeof value === 'boolean' ? null : `${f.label} must be on or off (true or false).`;
  if (f.type === 'roles') {
    if (!Array.isArray(value) || !value.length) return `${f.label}: choose at least one role.`;
    const unknown = value.filter((r) => !ROLES.includes(r));
    return unknown.length ? `${f.label}: unknown role ${unknown.join(', ')}. Roles: ${ROLES.join(', ')}.` : null;
  }
  const unit = (n) => (f.unit ? `${f.unit} ${n.toLocaleString('en-AU')}` : `${n}%`);
  if (typeof value !== 'number' || !Number.isFinite(value)) return `${f.label} must be a number.`;
  if (value < f.min || value > f.max) return `${f.label} must be between ${unit(f.min)} and ${unit(f.max)}.`;
  const steps = (value - f.min) / f.step;
  if (Math.abs(steps - Math.round(steps)) > 1e-9) return f.step === 1 ? `${f.label} must be a whole number.` : `${f.label} must be in steps of ${unit(f.step)}.`;
  return null;
}

/** Known roles, each once, in the usual order; `fallback` when none is left. */
export function normaliseRoles(roles, fallback = ['admin']) {
  const wanted = new Set(Array.isArray(roles) ? roles : []);
  const out = ROLES.filter((r) => wanted.has(r));
  return out.length ? out : [...fallback];
}

/**
 * Check a save request: { matchThreshold?, priceTolerancePct?, confidenceFloor?, expectedVersion, reason }.
 * Returns { values, expectedVersion, reason, problems }. Anything else is a problem.
 */
export function validatePolicyInput(body) {
  const problems = [];
  const values = {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { values, problems: ['Send the settings as a JSON object.'] };
  const { expectedVersion, reason, ...rest } = body;
  for (const [key, value] of Object.entries(rest)) {
    const p = valueProblem(key, value);
    if (p) problems.push(p);
    else values[key] = byKey[key].type === 'switch' ? value : byKey[key].type === 'roles' ? normaliseRoles(value) : roundTo(value, byKey[key].step);
  }
  if (!Object.keys(rest).length) problems.push('Send at least one setting to change.');
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) problems.push('Send expectedVersion: the version of the settings you are changing.');
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (why.length < 3) problems.push('Give a reason for the change.');
  return { values, expectedVersion, reason: why.slice(0, 500), problems };
}

const usable = (doc) => Object.fromEntries(KEYS.map((k) => [k, doc && !valueProblem(k, doc[k]) ? doc[k] : ENV_DEFAULTS[k]]));

let current = { ...ENV_DEFAULTS, version: 0, updatedBy: null, updatedAt: null };
let loadedAt = 0;

/** Lay a settings document's values over config.policy (the one policy object). */
function apply(doc) {
  const v = usable(doc);
  config.policy.matchThreshold = v.matchThreshold;
  config.policy.priceTolerancePct = v.priceTolerancePct;
  config.policy.minConfidence = Math.round(v.confidenceFloor) / 100; // whole percent: 90 -> 0.9
  config.policy.requireDeliverySlip = v.requireDeliverySlip;
  for (const k of AUTOMATION_KEYS) config.policy[k] = v[k];
  config.policy.autoScheduleMaxAmount = v.autoScheduleMaxAmount;
  config.policy.slipRecorderRoles = v.slipRecorderRoles;
  current = { ...v, version: doc?.version ?? 0, updatedBy: doc?.updatedBy?.id ? { id: doc.updatedBy.id, name: doc.updatedBy.name } : null, updatedAt: doc?.updatedAt ?? null };
  loadedAt = Date.now();
  return current;
}

/** The settings document, created with the environment's values the first time (race-safe). */
async function ensure() {
  return PolicySettings.findOneAndUpdate(
    { _id: POLICY_ID },
    { $setOnInsert: { ...ENV_DEFAULTS, version: 1, updatedBy: { id: 'system:defaults', name: 'Defaults (environment)' }, updatedAt: new Date() } },
    { upsert: true, new: true },
  ).lean();
}

export async function loadPolicy() {
  return apply(await ensure());
}

/** Re-read the settings if this instance's copy is older than REFRESH_MS. Never throws. */
export async function refreshPolicy({ now = Date.now(), log = console } = {}) {
  if (now - loadedAt < REFRESH_MS) return;
  try {
    await loadPolicy();
  } catch (err) {
    loadedAt = now; // try again after REFRESH_MS, not on every request
    log.error?.(`Could not load the policy settings; keeping the current values: ${err?.message}`);
  }
}

/** The values and version in force now, for an invoice run's snapshot. */
export const policySnapshot = () => ({
  matchThreshold: current.matchThreshold,
  priceTolerancePct: current.priceTolerancePct,
  confidenceFloor: current.confidenceFloor,
  requireDeliverySlip: current.requireDeliverySlip,
  ...Object.fromEntries(AUTOMATION_KEYS.map((k) => [k, current[k]])),
  autoScheduleMaxAmount: current.autoScheduleMaxAmount,
  slipRecorderRoles: current.slipRecorderRoles,
  version: current.version,
});

const view = () => ({
  fields: POLICY_FIELDS.map((f) => ({ ...f, value: current[f.key], default: ENV_DEFAULTS[f.key] })),
  version: current.version,
  updatedBy: current.updatedBy,
  updatedAt: current.updatedAt,
});

/** GET /api/settings/policy: any signed-in role. With the latest changes from the audit log. */
export async function getPolicySettings(actor) {
  requireActor(actor);
  await loadPolicy();
  const history = (await sampleLedger.listAudit({ subjectId: POLICY_ID, limit: 200 }))
    .filter((e) => e.subjectKind === 'settings')
    .slice(-10)
    .reverse()
    .map((e) => ({ at: e.at, actor: e.actor, from: e.from, to: e.to, reason: e.reason, detail: e.detail }));
  return { ...view(), history };
}

const shown = (key, value) => {
  const f = byKey[key];
  if (f.type === 'switch') return value ? 'on' : 'off';
  if (f.type === 'roles') return (value || []).join(', ') || 'none';
  return f.unit ? `${f.unit} ${Number(value).toLocaleString('en-AU')}` : `${value}%`;
};

/**
 * PUT /api/settings/policy: an administrator saves new values from the version
 * they looked at. 400 for anything out of bounds (nothing saved), 409 when
 * someone else saved first. Audited with every old and new value and the reason.
 */
export async function savePolicySettings(body, actor) {
  requireActor(actor, 'admin');
  const { values, expectedVersion, reason, problems } = validatePolicyInput(body);
  if (problems.length) throw new HttpError(400, problems.join(' '));
  const before = await ensure();
  if (before.version !== expectedVersion) {
    throw new HttpError(409, `Someone else saved the settings first (now version ${before.version}). Reload them and try again.`, { version: before.version });
  }
  // A document saved before a setting existed has the default for it.
  const was = usable(before);
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const changed = KEYS.filter((k) => k in values && !same(values[k], was[k]));
  if (!changed.length) throw new HttpError(400, 'No value was changed.');
  const at = new Date();
  const saved = await PolicySettings.findOneAndUpdate(
    { _id: POLICY_ID, version: expectedVersion },
    { $set: { ...Object.fromEntries(changed.map((k) => [k, values[k]])), updatedBy: { id: String(actor.id), name: actor.name }, updatedAt: at }, $inc: { version: 1 } },
    { new: true },
  ).lean();
  if (!saved) {
    const now = await PolicySettings.findById(POLICY_ID).lean();
    throw new HttpError(409, `Someone else saved the settings first (now version ${now?.version}). Reload them and try again.`, { version: now?.version });
  }
  apply(saved);
  await recordAudit({
    subjectKind: 'settings',
    subjectId: POLICY_ID,
    actor: actor.name,
    actorId: actor.id,
    action: 'policy_changed',
    from: `v${before.version}`,
    to: `v${saved.version}`,
    reason,
    detail: changed.map((k) => `${byKey[k].label}: ${shown(k, was[k])} -> ${shown(k, saved[k])}`).join('; '),
  });
  return getPolicySettings(actor);
}
