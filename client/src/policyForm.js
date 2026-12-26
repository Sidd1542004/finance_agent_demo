// The Admin screen's policy sliders and switches, as plain functions (no React), so they
// can be tested with node --test. The limits, steps and defaults come from
// the server (GET /api/admin/policy); nothing here repeats them. The server
// checks every value again when it is saved.

const decimals = (step) => (String(step).split('.')[1] || '').length;
const round = (n, places) => Number(n.toFixed(places));
const isFraction = (setting) => setting.format === 'fraction';
/** An on/off setting (type 'switch', e.g. requireDeliverySlip) rather than a slider. */
export const isSwitch = (setting) => setting.type === 'switch';
/** An amount in a currency (type 'amount', e.g. autoScheduleMaxAmount in AUD), typed in a box. */
export const isAmount = (setting) => setting.type === 'amount';
/** A choice of roles (type 'roles', e.g. slipRecorderRoles), as checkboxes. */
export const isRoles = (setting) => setting.type === 'roles';

/** A stored value as shown on the slider: fractions as percentages (0.99 -> 99). */
export function toDisplay(setting, value) {
  return isFraction(setting) ? round(value * 100, Math.max(0, decimals(setting.step) - 2)) : value;
}

/** A slider position back to the stored value (99 -> 0.99). */
export function fromDisplay(setting, shown) {
  const n = Number(shown);
  return isFraction(setting) ? round(n / 100, decimals(setting.step)) : round(n, decimals(setting.step));
}

/** The slider's min, max and step, in the units it shows. */
export function displayRange(setting) {
  return { min: toDisplay(setting, setting.min), max: toDisplay(setting, setting.max), step: isFraction(setting) ? round(setting.step * 100, 4) : setting.step };
}

export const formatValue = (setting, value) => {
  if (isSwitch(setting)) return value ? 'On' : 'Off';
  if (isRoles(setting)) return (value || []).length ? value.join(', ') : 'None';
  if (isAmount(setting)) return `${setting.unit || 'AUD'} ${Number(value).toLocaleString('en-AU')}`;
  return `${toDisplay(setting, value)}%`;
};

/** The roles with one turned on or off, in the order the server lists them. */
export function toggleRole(setting, value, role, on) {
  const wanted = new Set(value || []);
  if (on) wanted.add(role);
  else wanted.delete(role);
  return (setting.options || []).filter((r) => wanted.has(r));
}

/** Why a value would be refused, or null. The same limits the server applies. */
export function valueProblem(setting, value) {
  if (isSwitch(setting)) return typeof value === 'boolean' ? null : `${setting.label} must be on or off.`;
  if (isRoles(setting)) return Array.isArray(value) && value.length ? null : `${setting.label}: choose at least one role.`;
  if (typeof value !== 'number' || !Number.isFinite(value)) return `${setting.label} must be a number.`;
  if (value < setting.min || value > setting.max) return `${setting.label} must be between ${formatValue(setting, setting.min)} and ${formatValue(setting, setting.max)}.`;
  return null;
}

/** { key: value } for the settings the person moved away from their current value. */
export function changedValues(settings, draft) {
  const out = {};
  for (const s of settings) if (Object.hasOwn(draft, s.key) && JSON.stringify(draft[s.key]) !== JSON.stringify(s.value)) out[s.key] = draft[s.key];
  return out;
}

/** The policy an invoice run was checked against, in words: "Checked at 99% match threshold (policy v3)". */
export function checkedAtText(snapshot) {
  if (!snapshot || typeof snapshot.matchThreshold !== 'number') return null;
  return `Checked at ${snapshot.matchThreshold}% match threshold${snapshot.version ? ` (policy v${snapshot.version})` : ''}`;
}

// ---------- Settings page layout (views/Settings.jsx) ----------

/** The cards, in order. A setting the server adds later, in no card, goes under "Other settings". */
export const SETTINGS_SECTIONS = Object.freeze([
  { id: 'checks', title: 'Invoice checks', keys: ['matchThreshold', 'priceTolerancePct', 'confidenceFloor', 'requireDeliverySlip', 'slipRecorderRoles'] },
  { id: 'automation', title: 'Agent automations', group: 'automation' },
  { id: 'other', title: 'Other settings' },
]);

/** [{ id, title, fields }] for the cards that have settings, each setting in exactly one card. */
export function settingsSections(fields) {
  const placed = new Set();
  const out = [];
  for (const sec of SETTINGS_SECTIONS) {
    const mine = sec.keys
      ? sec.keys.map((k) => fields.find((f) => f.key === k)).filter(Boolean)
      : sec.group
        ? fields.filter((f) => f.group === sec.group)
        : fields.filter((f) => !placed.has(f.key));
    const fresh = mine.filter((f) => !placed.has(f.key));
    fresh.forEach((f) => placed.add(f.key));
    if (fresh.length) out.push({ id: sec.id, title: sec.title, fields: fresh });
  }
  return out;
}

/** A setting's help as one line (its first sentence) and the rest, shown under "More". */
export function splitHelp(help = '') {
  const text = String(help).trim();
  const m = /^(.+?[.!?])\s+(\S.*)$/s.exec(text);
  return m ? { short: m[1], more: m[2] } : { short: text, more: '' };
}

/** The summary at the top, from the saved values: automations on and off, the payment limit, the thresholds. */
export function policySummary(fields) {
  const byKey = Object.fromEntries(fields.map((f) => [f.key, f]));
  const shown = (key) => (byKey[key] ? formatValue(byKey[key], byKey[key].value) : null);
  const automations = fields.filter((f) => f.group === 'automation' && isSwitch(f));
  return {
    on: automations.filter((f) => f.value).map((f) => f.label),
    off: automations.filter((f) => !f.value).map((f) => f.label),
    paymentLimit: shown('autoScheduleMaxAmount'),
    match: shown('matchThreshold'),
    confidence: shown('confidenceFloor'),
  };
}

/** Which cards are open, remembered in this browser (all open until someone closes one). */
export const SETTINGS_OPEN_KEY = 'foa:settings:open';
export function openSections(storage = globalThis.localStorage) {
  try {
    const v = JSON.parse(storage?.getItem(SETTINGS_OPEN_KEY) || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
export function rememberOpenSection(id, open, storage = globalThis.localStorage) {
  const next = { ...openSections(storage), [id]: Boolean(open) };
  try {
    storage?.setItem(SETTINGS_OPEN_KEY, JSON.stringify(next));
  } catch {
    /* blocked storage: just not remembered */
  }
  return next;
}
