// Where Simple mode is, in the address bar: ?view=simple&screen=review&id=<invoice>&step=2.
// Back and forward in the browser move between wizard steps; a reload stays put.
// Only these keys are used (and source=mailbox for the add wizard); other parameters are left alone.

export const SCREENS = ['home', 'add', 'review'];

/** The Simple mode route in a query string: { screen, id, step } (step counts from 1). */
export function parseRoute(search) {
  const q = new URLSearchParams(search || '');
  const asked = SCREENS.includes(q.get('screen')) ? q.get('screen') : 'home';
  const id = /^[a-f0-9]{24}$/i.test(q.get('id') || '') ? q.get('id') : null;
  // A review needs an invoice; without one, home.
  const screen = asked === 'review' && !id ? 'home' : asked;
  const step = screen === 'home' ? 1 : Math.max(1, Math.min(9, Number.parseInt(q.get('step'), 10) || 1));
  // The add wizard keeps the invoice it added (its result step survives a reload), and may
  // start with the mailbox check (the dashboard's "Check the mailbox").
  const source = screen === 'add' && q.get('source') === 'mailbox' ? 'mailbox' : null;
  return { screen, id: screen === 'review' || screen === 'add' ? id : null, step, ...(source ? { source } : {}) };
}

/** The query string for a route, keeping any other parameters already there. */
export function routeSearch({ screen = 'home', id = null, step = 1, source = null } = {}, current = '') {
  const q = new URLSearchParams(current || '');
  for (const k of ['view', 'screen', 'id', 'step', 'source']) q.delete(k);
  q.set('view', 'simple');
  if (screen !== 'home') q.set('screen', screen);
  if (id) q.set('id', id);
  if (screen !== 'home' && step > 1) q.set('step', String(step));
  if (screen === 'add' && source === 'mailbox') q.set('source', 'mailbox');
  return `?${q.toString()}`;
}

/** Is the address asking for Simple mode (or Full view)? null when it says neither. */
export function viewInAddress(search) {
  const v = new URLSearchParams(search || '').get('view');
  return v === 'simple' || v === 'full' ? v : null;
}

/** The person's remembered choice, per account (a convenience only: it may be missing). */
export const viewKey = (userId) => `foa:view:${userId}`;
export function rememberedView(userId, storage = globalThis.localStorage) {
  try {
    const v = storage?.getItem(viewKey(userId));
    return v === 'full' || v === 'simple' ? v : null;
  } catch {
    return null;
  }
}
export function rememberView(userId, view, storage = globalThis.localStorage) {
  try {
    storage?.setItem(viewKey(userId), view);
  } catch {
    /* private window or blocked storage: the choice is just not remembered */
  }
}
