// The Simple view demo, rehearsed end to end (docs/demo-script.md; selectors and flow
// from scripts/demo-path.mjs). Four people signed in at once, one browser context
// each: admin setup, reviewer, approver, payer, phone, final checks.
//
// Every check is a test.step with expect.soft, so a failure is recorded and the run
// goes on; only a failed sign-in or Load demo month stops it. Each step leaves a
// desktop screenshot; console errors, page errors and HTTP 5xx are filed under the
// step they happened in. See e2e/README.md.

import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { E2E_DIR, accounts, httpCredentials, isLocal } from './lib/env.js';
import { bypassFor } from './lib/bypass.js';
import { deliveryProblem, setupProblem } from './lib/delivery.js';
import { createRecord, writeReports } from './lib/record.js';

const BASE = process.env.BASE;
const ORIGIN = new URL(BASE).origin;
const LOCAL = isLocal(BASE);
const AI = process.env.REHEARSAL_AI || 'unknown';
const READ_TIMEOUT = 60000 * 2; // the agent reading one invoice (AI on: up to 60 s, plus the checks)
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const FLAT = '.wizard-nav { position: static !important; }'; // full-page shots: the sticky Back/Next bar at the end
const MAILBOX = 'http://127.0.0.1:4010'; // scripts/simulated-mailbox-server.mjs (local only)
const BLUEGUM = '36600733916';
const DATE = new Date().toISOString().slice(0, 10);
const RESULTS = path.join(E2E_DIR, 'results');
// What the agent does on its own (Settings, all five switches on or all off), and whether
// it trusts its readings enough to act on them (AI reader on, or a confidence floor at or
// under 90%): both from lib/preflight.js.
const AUTO = process.env.REHEARSAL_AUTOMATION === 'on';
const TRUSTED = process.env.REHEARSAL_TRUSTED === 'yes';
// Invoices by status after Load demo month. Trusted readings: the two clean Bluegum invoices
// are read confidently (Under Review) and the agent puts HOS-10517 On Hold itself for the
// price above the order; otherwise all seven wait in Needs Review. With the automations on,
// the agent also rejects the copy of HOS-10482 (identical document, even when it does not
// trust the reading) and, with trusted readings, CPS-0388 (no known supplier, no PO).
const DEMO_STATUSES = AUTO
  ? TRUSTED
    ? { needs_review: 2, under_review: 2, on_hold: 1, payment_pending: 2, rejected: 3 }
    : { needs_review: 6, payment_pending: 2, rejected: 2 }
  : TRUSTED
    ? { needs_review: 4, under_review: 2, on_hold: 1, payment_pending: 2, rejected: 1 }
    : { needs_review: 7, payment_pending: 2, rejected: 1 };
// Invoices waiting for a decision (the dashboard's rows).
const ROWS = (DEMO_STATUSES.needs_review || 0) + (DEMO_STATUSES.under_review || 0) + (DEMO_STATUSES.on_hold || 0);
const FLOW = `automations ${AUTO ? 'on' : 'off'}, readings ${TRUSTED ? 'trusted' : 'not trusted'}`;
// The largest payment the agent schedules on its own (Settings, AUD) and who may record a delivery slip.
const LIMIT = Number(process.env.REHEARSAL_AUTO_LIMIT || 5000);
const SLIP_ROLES = (process.env.REHEARSAL_SLIP_ROLES || 'admin').split(',');
const BG0914_TOTAL = 18029; // the demo month's BG-2026-0914, AUD
const BG0914_ABOVE = AUTO && BG0914_TOTAL > LIMIT;
const SLIP_FILE = {
  name: 'HOS-10560-delivery-slip.pdf',
  mimeType: 'application/pdf',
  buffer: Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n'),
};
const HOLD_NOTE = "Waiting for the supplier's PO number";

test('Simple view demo rehearsal', async ({ browser }, testInfo) => {
  const startedAt = Date.now();
  fs.rmSync(path.join(RESULTS, 'shots'), { recursive: true, force: true });
  const record = createRecord(RESULTS);
  const { accounts: acc } = accounts();
  const people = {}; // role -> { context, page }
  const clean = (s) =>
    String(s ?? '')
      .replace(/\x1b\[[0-9;]*m/g, '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !/^(at |Call log:|- )/.test(l))
      .slice(0, 6)
      .join(' ');

  // ----- one step: run it, never stop (unless hard), screenshot, record -----
  // slowOk: Load demo month and the agent reading an invoice are not flagged as slow.
  // allow: console errors this step causes on purpose (e.g. the 409 of a stale decision).
  async function step(role, name, fn, { hard = false, page = people[role]?.page, skip = null, slowOk = false, allow = null } = {}) {
    return test.step(`${role}: ${name}`, async () => {
      record.begin(role, name, allow);
      const t0 = Date.now();
      if (skip) {
        const n = record.add({ role, step: name, status: 'skip', what: [skip], shot: null, ms: 0, slowOk });
        testInfo.annotations.push({ type: 'skipped', description: `#${n} ${role}: ${name}: ${skip}` });
        return;
      }
      const errorsBefore = testInfo.errors.length;
      const issuesBefore = record.issues.length;
      const what = [];
      let outcome;
      try {
        outcome = await fn(page);
      } catch (e) {
        if (hard) {
          record.add({ role, step: name, status: 'fail', what: [clean(e.message)], shot: null, ms: Date.now() - t0, slowOk });
          throw e;
        }
        what.push(clean(e.message));
        expect.soft(null, `${role}: ${name}: ${clean(e.message)}`).toBeTruthy();
      }
      for (const e of testInfo.errors.slice(errorsBefore)) if (!what.some((w) => clean(e.message).includes(w))) what.push(clean(e.message));
      for (const i of record.issues.slice(issuesBefore)) what.push(i.what);
      const failed = testInfo.errors.length > errorsBefore || record.issues.length > issuesBefore;
      if (outcome?.skip && !failed) what.push(outcome.skip);
      if (outcome?.note) what.push(outcome.note);
      const ms = Date.now() - t0; // the step itself, not its screenshot
      const n = record.steps.length + 1;
      let shot = null;
      if (page && !page.isClosed()) {
        shot = record.shotPath(n, role, name);
        try {
          await page.waitForTimeout(250);
          await page.screenshot({ path: path.join(RESULTS, shot), fullPage: true, style: FLAT, timeout: 20000 });
          if (failed) await testInfo.attach(`#${n} ${role}: ${name}`, { path: path.join(RESULTS, shot), contentType: 'image/png' });
        } catch {
          shot = null;
        }
      }
      const status = failed ? 'fail' : outcome?.skip ? 'skip' : 'pass';
      if (status === 'skip') testInfo.annotations.push({ type: 'skipped', description: `${role}: ${name}: ${outcome.skip}` });
      record.add({ role, step: name, status, what: [...new Set(what)], shot, ms, slowOk });
    });
  }

  // ----- helpers on a page -----
  // Open a screen and wait until it is ready. If it is not ready in time it is loaded
  // once more (recorded: "every screen loaded on the first try" is a final check).
  const roleOf = (page) => Object.entries(people).find(([, p]) => p.page === page)?.[0] || 'unknown';
  const visit = async (page, url, ready, timeout = 60000) => {
    try {
      await page.goto(url);
      await ready(timeout);
    } catch (e) {
      record.retry(roleOf(page), `${url}: not ready on the first try (${clean(e.message).slice(0, 160)})`);
      await page.goto(url);
      await ready(timeout);
    }
  };
  const home = (page) => visit(page, '/?view=simple', (timeout) => page.locator('.simple-home h1').waitFor({ timeout }), 90000);
  const screen = (page, query, heading) =>
    visit(page, `/?view=simple&${query}`, (timeout) => page.getByRole('heading', { name: heading, exact: true }).first().waitFor({ timeout }));
  const atStep = (page, where, name, timeout = 30000) =>
    page
      .locator('.wizard-head')
      .filter({ hasText: where })
      .filter({ has: page.locator('.wizard-step-heading', { hasText: name }) })
      .waitFor({ timeout });
  const openFromDashboard = async (page, number) => {
    await home(page);
    await page.locator('.cc-table tbody tr', { hasText: number }).getByRole('button', { name: 'Review' }).click();
    await atStep(page, 'Step 1 of 4', 'What the agent found');
    await expect(page.locator('.wizard-title')).toContainText(number);
  };
  const decide = async (page, option, note) => {
    await page.getByRole('button', { name: 'Decide' }).click();
    await atStep(page, 'Step 2 of 4', 'Decide');
    await page.getByRole('radio', { name: option }).first().check();
    await page.getByRole('button', { name: 'Add a note' }).click();
    if (note) await page.fill('#review-note', note);
    await page.getByRole('button', { name: /^Confirm:/ }).click();
    await atStep(page, 'Step 4 of 4', 'Done');
  };
  const invoiceIdInAddress = (page) => new URL(page.url()).searchParams.get('id');
  const readInvoice = async (page, id) => {
    const res = await page.context().request.get(`/api/invoices/${id}`);
    expect(res.ok(), `GET /api/invoices/${id}: ${res.status()}`).toBeTruthy();
    return (await res.json()).invoice;
  };
  // What the agent read, not its wording: supplier, number and total.
  const expectRead = (invoice, { supplier, number, total }) => {
    const e = invoice?.extracted || {};
    expect.soft(e.vendorName || '', 'supplier read').toMatch(supplier);
    expect.soft(e.invoiceNumber, 'invoice number read').toBe(number);
    expect.soft(Number(e.total), 'total read').toBeCloseTo(total, 2);
  };
  const addAndWait = async (page) => {
    await page.getByRole('button', { name: 'See the result' }).waitFor({ timeout: READ_TIMEOUT });
    await page.getByRole('button', { name: 'See the result' }).click();
    await atStep(page, 'Step 3 of 3', 'The result');
    return readInvoice(page, invoiceIdInAddress(page));
  };
  const startAdd = (page) => visit(page, '/?view=simple&screen=add', (timeout) => atStep(page, 'Step 1 of 3', 'Choose an invoice', timeout));
  const noSideScroll = async (page, where = '') => {
    const [scroll, width] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
    expect.soft(scroll, `${where ? `${where}: ` : ''}page is ${scroll}px wide in a ${width}px window (sideways scroll)`).toBeLessThanOrEqual(width);
  };
  // The administrator's controls (Load demo month, Reset, the Simple / Full switch) are in the profile menu.
  const openProfile = async (page) => {
    if (await page.locator('.profile-panel:visible').count()) return;
    await page.locator('.profile-btn').click();
    await page.locator('.profile-panel').waitFor({ state: 'visible' });
  };
  // Load demo month from the profile menu; done when the shell is no longer busy with it.
  const loadDemoMonth = async (page) => {
    await openProfile(page);
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: 'Load demo month' }).click();
    await page.locator('.shell[data-busy=demo]').waitFor({ timeout: 15000 });
    await expect(page.locator('.shell[data-busy=demo]')).toHaveCount(0, { timeout: 10 * 60000 });
  };
  // With the AI on, Groq's limits make some invoices wait: the agent reads them in the background after
  // the load, while a page is open. Returns the seconds until nothing waits; fails after 8 minutes.
  const agentFinished = async (page) => {
    const t0 = Date.now();
    await expect
      .poll(async () => (await (await page.context().request.post('/api/agent/queue', { headers: { 'x-foa-request': '1', origin: ORIGIN } })).json()).waiting ?? 0, {
        message: 'invoices still waiting for the agent',
        timeout: 8 * 60000,
        intervals: [5000],
      })
      .toBe(0);
    return Math.round((Date.now() - t0) / 1000);
  };
  // Ask the agent (the drawer on every Simple screen); the answer's text.
  const askAgent = async (page, question) => {
    await page.locator('.ask-fab').click();
    const drawer = page.locator('.ask-drawer');
    await drawer.locator('#ask-q').fill(question);
    await drawer.getByRole('button', { name: 'Send' }).click();
    await expect(drawer.locator('.ask-answer').first()).toBeVisible({ timeout: 60000 });
    await expect(drawer.getByRole('button', { name: 'Asking…' })).toHaveCount(0, { timeout: 60000 });
    const text = await drawer.locator('.ask-answer').first().innerText();
    await page.locator('.ask-fab').click();
    return text;
  };
  const askRefusal = async (page) => {
    await page.locator('.ask-fab').click();
    const drawer = page.locator('.ask-drawer');
    await drawer.locator('#ask-q').fill('What did the month-end report say for this month?');
    await drawer.getByRole('button', { name: 'Send' }).click();
    await expect(drawer.getByText('Month-end reports are for approvers and administrators.')).toBeVisible({ timeout: 60000 });
    const text = await drawer.innerText();
    expect.soft(text, 'no figures in the answer').not.toMatch(/AUD\s?[\d,]+\.\d{2}|\$\s?[\d,]+\.\d{2}/);
    await page.locator('.ask-fab').click();
  };
  const fullView = async (page, tab) => {
    await visit(page, '/?view=full', (timeout) => page.locator('.mainnav-item').first().waitFor({ timeout }));
    await page.locator('.mainnav-item', { hasText: tab }).click();
  };

  try {
    // ===== sign in: all four at once, through the API (no password in any trace, screenshot or video) =====
    for (const role of ['admin', 'reviewer', 'approver', 'payer']) {
      await step(
        role,
        'sign in',
        async () => {
          const context = await browser.newContext({
            baseURL: BASE,
            viewport: DESKTOP,
            // The site's own password (if any) goes only to this origin, like the Vercel bypass below.
            httpCredentials: httpCredentials() && { ...httpCredentials(), origin: ORIGIN },
            recordVideo: { dir: testInfo.outputPath(`video-${role}`), size: DESKTOP },
          });
          await bypassFor(context, ORIGIN);
          const res = await context.request.post('/api/auth/login', {
            data: { email: acc[role].email, password: acc[role].password },
            headers: { 'x-foa-request': '1', origin: ORIGIN },
          });
          if (!res.ok()) throw new Error(`${role} could not sign in (HTTP ${res.status()})`);
          // The account's real name (the Preview's people are not the demo's Ada, Rita, Priya and Sam).
          const name = (await res.json())?.user?.name;
          if (!name) throw new Error(`${role}: the sign-in answer has no name`);
          // Tracing starts after sign-in, so the password is never in a trace.
          await context.tracing.start({ screenshots: true, snapshots: true, title: role });
          const page = await context.newPage();
          page.on('console', (m) => m.type() === 'error' && record.problem(role, `Console error: ${m.text().slice(0, 300)}`));
          page.on('pageerror', (e) => record.problem(role, `Page error: ${e.message.slice(0, 300)}`));
          page.on('response', (r) => r.status() >= 500 && record.problem(role, `HTTP ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`));
          page.on('requestfailed', (r) => {
            const why = r.failure()?.errorText || '';
            if (new URL(r.url()).pathname.startsWith('/api/') && !/ABORTED|cancel/i.test(why))
              record.problem(role, `Request failed: ${r.method()} ${new URL(r.url()).pathname} (${why})`);
          });
          people[role] = { context, page, name };
          await home(page);
        },
        { hard: true, page: null },
      );
    }
    const { admin: { page: ada } = {}, reviewer: { page: rita } = {}, approver: { page: priya } = {}, payer: { page: sam } = {} } = people;
    const nameOf = (role) => people[role]?.name || role;
    const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // ===== admin setup =====
    await step(
      'admin',
      'Load demo month',
      async () => {
        const t0 = Date.now();
        await loadDemoMonth(ada);
        const loaded = ((Date.now() - t0) / 1000).toFixed(1);
        const waited = await agentFinished(ada);
        await home(ada);
        await expect(ada.locator('.cc-table tbody tr')).toHaveCount(ROWS, { timeout: 30000 });
        return { note: `The load took ${loaded} s; the agent finished reading in the background ${waited} s later.` };
      },
      { hard: true, slowOk: true },
    );
    for (const role of ['reviewer', 'approver', 'payer']) await home(people[role].page);
    const statusCounts = async () => {
      const items = (await (await ada.context().request.get('/api/invoices?filter=all&limit=200')).json()).items || [];
      const by = {};
      for (const i of items) by[i.status] = (by[i.status] || 0) + 1;
      return { items, by };
    };
    await step('admin', `Load demo month: invoices by status (AI reader ${AI}, ${FLOW})`, async () => {
      expect.soft((await statusCounts()).by, 'invoices by status after Load demo month').toEqual(DEMO_STATUSES);
    });

    // What the agent found, as the dashboard says it. An invoice the agent rejected is not on it.
    const chipOf = async (page, number) => {
      const chip = page.locator(`.cc-table tbody tr[data-invoice="${number}"] .cc-chip`);
      if (!(await chip.count())) return null;
      return (await chip.first().innerText()).replace(/\s*\+\d+\s*$/, '').trim();
    };
    await step('reviewer', 'dashboard: what the agent found on the five problem invoices', async () => {
      await home(rita);
      for (const [number, label] of [
        ['CPS-0388', AUTO && TRUSTED ? null : 'Unknown supplier, invalid ABN'],
        ['HOS-10482', AUTO ? null : 'Possible duplicate'],
        ['BG-2026-0951', 'No purchase order'],
        ['HOS-10560', 'No delivery slip yet'],
        ['HOS-10517', 'Price above the order'],
      ])
        expect.soft(await chipOf(rita, number), `${number}: what the agent found`).toBe(label);
    });
    await step('reviewer', 'dashboard: BG-2026-0914 and BG-2026-0977 are ready to approve', async () => {
      const off = [];
      for (const number of ['BG-2026-0914', 'BG-2026-0977']) {
        const label = await chipOf(rita, number);
        // The rules reader (AI off) reads with less confidence than the minimum, so the
        // agent asks a person to check how it was read. With the AI reader on it is ready.
        if (AI === 'off' && label === 'Check how it was read') off.push(number);
        else expect.soft(label, `${number}: what the agent found`).toBe('Ready to approve');
      }
      if (off.length)
        return { skip: `AI reader off: ${off.join(' and ')} show "Check how it was read" (rules-reader confidence below the minimum) instead of "Ready to approve".` };
    });
    // Opens an invoice's page as a person would: search for its number (and, if given, choose a
    // status filter). Returns the list row's text, read before Open replaces the list with the page.
    const openInvoicePage = async (page, number, statusFilter) => {
      await screen(page, 'screen=invoices', 'Invoices');
      if (statusFilter) await page.getByLabel('Status').selectOption({ label: statusFilter });
      await page.getByLabel('Search by number or supplier').fill(number);
      const row = page.locator('.browse-list li', { hasText: number });
      await expect(row).toHaveCount(1, { timeout: 30000 });
      const rowText = await row.innerText();
      await row.getByRole('button', { name: 'Open' }).click();
      await expect(page.locator('.invoice-page')).toBeVisible({ timeout: 30000 });
      return rowText;
    };
    const agentDone = (page) => page.locator('.invoice-page .agent-done');
    await step(
      'reviewer',
      'the agent rejected the copy of HOS-10482 as a duplicate, linking the original',
      async () => {
        await openInvoicePage(rita, 'HOS-10482', 'Rejected');
        await expect(agentDone(rita)).toContainText('Done by the agent: Rejected as a duplicate');
        await expect(agentDone(rita)).toContainText('identical document');
        await agentDone(rita)
          .getByRole('link', { name: /Open the original/ })
          .click();
        // The original: the demo month's HOS-10482, already approved and paid by cheque.
        await expect(rita.locator('.invoice-page')).toContainText('It is in Payment Pending', { timeout: 30000 });
      },
      { skip: AUTO ? null : 'Automations off: the copy waits for a person ("Possible duplicate").' },
    );
    await step(
      'reviewer',
      'the agent rejected CPS-0388: no known supplier and no purchase order',
      async () => {
        await openInvoicePage(rita, 'CPS-0388', 'Rejected');
        await expect(agentDone(rita)).toContainText('Done by the agent: Rejected: neither a known supplier nor a purchase order');
      },
      { skip: AUTO && TRUSTED ? null : `${FLOW}: CPS-0388 waits for a person.` },
    );
    await step('reviewer', 'Invoices: SCP-7790 is rejected for GST', async () => {
      await screen(rita, 'screen=invoices', 'Invoices');
      await rita.getByLabel('Search by number or supplier').fill('SCP-7790');
      const row = rita.locator('.browse-list li', { hasText: 'SCP-7790' });
      await expect(row).toHaveCount(1, { timeout: 30000 });
      await expect(row).toContainText('Rejected');
      await row.getByRole('button', { name: 'Open' }).click();
      await expect(rita.locator('.invoice-page')).toContainText(/GST/, { timeout: 30000 });
    });

    await step('admin', 'Simple / Full switch is shown (in the profile menu)', async () => {
      await openProfile(ada);
      await expect(ada.locator('.profile-panel .view-switch')).toBeVisible();
      await ada.keyboard.press('Escape');
    });
    await step('admin', 'Full view Settings: delivery slip rule is on', async () => {
      await fullView(ada, 'Settings');
      await expect(ada.getByLabel('Require delivery slip for goods')).toBeChecked();
    });
    await step('admin', 'Full view Invoices: "Approver can also pay" shows No', async () => {
      await fullView(ada, 'Invoices');
      const row = ada.locator('div', { has: ada.locator('dt', { hasText: /^Approver can also pay$/ }) }).last();
      await expect(row.locator('dd')).toHaveText('No');
    });
    await step('admin', 'propose Bluegum bank details', async () => {
      await visit(ada, `/?view=simple&screen=propose-bank&abn=${BLUEGUM}`, (timeout) => atStep(ada, 'Step 1 of 3', 'The new details', timeout));
      await ada.getByLabel('Account name').fill('Bluegum IT Services (SIMULATED)');
      await ada.getByLabel('BSB').fill('999-003');
      await ada.getByLabel('Account number').fill('33916001');
      await ada.getByRole('button', { name: 'Where they came from' }).click();
      await atStep(ada, 'Step 2 of 3', 'Where they came from');
      await ada.locator('textarea').first().fill('Confirmed by phone with Bluegum accounts on the number in our records.');
      await ada.getByRole('button', { name: 'Submit for approval' }).click();
      await atStep(ada, 'Step 3 of 3', 'Submitted');
    });

    // ===== reviewer =====
    await step('reviewer', 'dashboard: no Simple / Full switch', async () => {
      await home(rita);
      await expect(rita.locator('.view-switch')).toHaveCount(0);
    });
    await step('reviewer', 'sidebar has no Payments, Bank reconciliation, Month-end report or Settings', async () => {
      const nav = (await rita.locator('.cc-nav-label').allTextContents()).map((t) => t.trim());
      for (const item of ['Payments', 'Bank reconciliation', 'Month-end report', 'Settings']) expect.soft(nav, `nav: ${nav.join(' | ')}`).not.toContain(item);
      expect.soft(nav, `nav: ${nav.join(' | ')}`).toContain('Supplier emails');
    });
    await step('reviewer', `${ROWS} invoices to decide`, async () => {
      await expect.soft(rita.locator('.cc-table tbody tr')).toHaveCount(ROWS);
      await expect.soft(rita.locator('[data-figure=waiting]')).toContainText(`${ROWS} invoices`);
    });
    let scpTotal = null;
    let scpId = null;
    await step(
      'reviewer',
      'add a sample: SCP-7731 is read',
      async () => {
        const samples = await (await rita.context().request.get('/api/samples')).json();
        scpTotal = samples.find((s) => s.id === 'quantity-variance')?.total;
        await startAdd(rita);
        await rita.locator('.simple-sample', { hasText: 'Bills for more than was delivered' }).click();
        const inv = await addAndWait(rita);
        scpId = inv?._id || null;
        expectRead(inv, { supplier: /Southern Cross Pallets/i, number: 'SCP-7731', total: scpTotal });
      },
      { slowOk: true },
    );
    // The sample is the same file as the demo month's SCP-7731: with the automations on the
    // agent rejects it as a duplicate at once, so there is nothing for the reviewer to query.
    const manualQuery = AUTO ? 'Automations on: the agent rejected the sample as a copy of the demo month’s SCP-7731, so there is no query to send.' : null;
    await step(
      'reviewer',
      'the sample SCP-7731 is rejected by the agent as a copy of the demo month’s',
      async () => {
        const inv = await readInvoice(rita, scpId);
        expect.soft(inv.status, 'the sample’s status').toBe('rejected');
        expect
          .soft(
            (inv.automation?.done || []).map((d) => d.kind),
            'what the agent did',
          )
          .toContain('duplicate_rejected');
        await visit(rita, `/?view=simple&screen=invoice&id=${scpId}`, (timeout) => agentDone(rita).waitFor({ timeout }));
        await expect(agentDone(rita)).toContainText('Done by the agent: Rejected as a duplicate of invoice SCP-7731');
      },
      { skip: AUTO ? null : 'Automations off: the sample waits for the reviewer.' },
    );
    await step(
      'reviewer',
      'SCP-7731 review shows ordered 12, delivered 10, billed 12',
      async () => {
        await rita.getByRole('button', { name: 'Review now' }).click();
        await atStep(rita, 'Step 1 of 4', 'What the agent found');
        await expect(rita.locator('.wizard-title')).toContainText('SCP-7731');
        const row = rita.locator('.review-table tbody tr').first();
        await expect(row.locator('td').nth(1)).toHaveText('12');
        await expect(row.locator('td').nth(2)).toHaveText('10');
        await expect(row.locator('td').nth(3)).toHaveText('12');
      },
      { skip: manualQuery },
    );
    await step(
      'reviewer',
      'SCP-7731: the delivery slip opens',
      async () => {
        const button = rita.locator('.documents').getByRole('button', { name: /Delivery slip/ });
        await expect(button).toBeEnabled();
        await button.click();
        await expect(rita.locator('.document-view iframe')).toBeVisible({ timeout: 30000 });
        await expect(rita.locator('.documents [role=alert]')).toHaveCount(0);
      },
      { skip: manualQuery },
    );
    await step(
      'reviewer',
      'SCP-7731 Decide has no Approve',
      async () => {
        await rita.getByRole('button', { name: 'Decide' }).click();
        await atStep(rita, 'Step 2 of 4', 'Decide');
        const options = await rita.locator('.review-option strong').allTextContents();
        expect.soft(options.join(' | '), 'the reviewer is offered').not.toMatch(/Approve/);
        expect.soft(options.join(' | ')).toMatch(/Ask the supplier/);
      },
      { skip: manualQuery },
    );
    await step(
      'reviewer',
      'draft the supplier query: AUD 84.70',
      async () => {
        await rita.getByRole('radio', { name: /Ask the supplier/ }).check();
        await rita.getByRole('button', { name: 'Draft query to supplier' }).click();
        await rita.getByText('Query to supplier: draft').waitFor({ timeout: 60000 });
        await expect(rita.locator('.dispute')).toContainText('84.70');
      },
      { skip: manualQuery },
    );
    await step(
      'reviewer',
      'send the supplier query',
      async () => {
        await rita.locator('.dispute').getByRole('button', { name: 'Send', exact: true }).click();
        await rita.getByText('Query to supplier: sent').waitFor({ timeout: 30000 });
      },
      { skip: manualQuery },
    );
    await step(
      'reviewer',
      'dashboard: the sample SCP-7731 is flagged "Possible duplicate" (the demo month has one)',
      async () => {
        await home(rita);
        expect.soft(await chipOf(rita, 'SCP-7731'), 'the sample SCP-7731: what the agent found').toBe('Possible duplicate');
      },
      { skip: manualQuery },
    );
    await step('reviewer', 'the preloaded SCP-7731: ordered 12, delivered 10, billed 12; billed for more than delivered', async () => {
      await screen(rita, 'screen=invoices', 'Invoices');
      await rita.getByLabel('Search by number or supplier').fill('SCP-7731');
      // The demo month's own SCP-7731 (approved for the received quantity), not the sample just added.
      const row = rita.locator('.browse-list li', { hasText: 'SCP-7731' }).filter({ hasNot: rita.getByText(/Waiting|Needs|Under review|On hold|Rejected/) });
      await expect(row.first()).toBeVisible({ timeout: 30000 });
      await row.first().getByRole('button', { name: 'Open' }).click();
      const page = rita.locator('.invoice-page');
      await expect(page).toContainText('It bills for more than was ordered or delivered.', { timeout: 30000 });
      const line = page.locator('.review-table tbody tr').first();
      await expect(line.locator('td').nth(1)).toHaveText('12');
      await expect(line.locator('td').nth(2)).toHaveText('10');
      await expect(line.locator('td').nth(3)).toHaveText('12');
      if (AUTO) {
        // The sample's review (where this is checked with the automations off) was not needed.
        const button = rita.locator('.invoice-page .documents').getByRole('button', { name: /Delivery slip/ });
        await expect(button, 'the delivery slip opens from the preloaded SCP-7731').toBeEnabled();
        await button.click();
        await expect(rita.locator('.document-view iframe')).toBeVisible({ timeout: 30000 });
        await expect(rita.locator('.documents [role=alert]')).toHaveCount(0);
      }
    });
    await step(
      'reviewer',
      'paste invoice text: CPS-0412 is read',
      async () => {
        await startAdd(rita);
        await rita
          .locator('#simple-paste-text')
          .fill(
            'TAX INVOICE\nCoastal Print Services\nABN 12 345 678 901\nInvoice number: CPS-0412\nInvoice date: 2026-12-18\nDue date: 2027-01-17\nBusiness cards, 500 x 2 @ 45.00 = 90.00\nSubtotal: 90.00\nGST: 9.00\nTotal: 99.00 AUD',
          );
        await rita.getByRole('button', { name: 'Add this text' }).click();
        expectRead(await addAndWait(rita), { supplier: /Coastal Print/i, number: 'CPS-0412', total: 99 });
      },
      { slowOk: true },
    );
    await step(
      'reviewer',
      'upload a PDF: HOS-10999 is read',
      async () => {
        await startAdd(rita);
        await rita.getByLabel('Invoice file').setInputFiles(path.join(E2E_DIR, 'fixtures', 'rehearsal-invoice.pdf'));
        await rita.getByRole('button', { name: 'Add this file' }).click();
        expectRead(await addAndWait(rita), { supplier: /Harbour Office Supplies/i, number: 'HOS-10999', total: 264 });
      },
      { slowOk: true },
    );
    await step('reviewer', 'HOS-10517 is On Hold by the agent, for the price', async () => {
      const id = (await statusCounts()).items.find((i) => i.extracted?.invoiceNumber === 'HOS-10517')?._id;
      expect(id, 'HOS-10517 is in the demo month').toBeTruthy();
      const invoice = await readInvoice(rita, id);
      // The rules reader (AI off) is less sure how it read the invoice, so the agent leaves it for a person.
      if (AI !== 'on' && invoice.status === 'needs_review') return { skip: 'AI reader off: the agent leaves HOS-10517 in Needs Review instead of holding it.' };
      expect.soft(invoice.status, 'HOS-10517 status').toBe('on_hold');
      const trail = (await (await rita.context().request.get(`/api/audit?subjectId=${id}&limit=100`)).json()).items || [];
      const hold = trail.find((e) => e.to === 'on_hold');
      expect.soft(hold, 'an audit entry moves it to On Hold').toBeTruthy();
      expect.soft(hold && (!hold.actorId || hold.actorId === 'system:agent'), `held by the agent, not a person (${hold?.actor})`).toBeTruthy();
      const state = await (await rita.context().request.get(`/api/invoices/${id}/state`)).json();
      expect.soft([hold?.reason, hold?.detail, state.sentence].filter(Boolean).join(' '), 'the reason mentions the price').toMatch(/price/i);
      // "Waiting for a decision" is the filter that includes On Hold.
      const rowText = await openInvoicePage(rita, 'HOS-10517', 'Waiting for a decision');
      expect.soft(rowText, 'the list row says On Hold').toContain('On Hold');
      await expect.soft(rita.locator('.invoice-page'), 'the invoice page says On Hold').toContainText('It is in On Hold');
      await expect.soft(rita.locator('.invoice-page .review-problems'), 'the problem names the price').toContainText(/price/i);
      if (AUTO && TRUSTED)
        await expect
          .soft(agentDone(rita), 'the agent emailed the supplier at the address on file')
          .toContainText(/Done by the agent: Emailed accounts@harbouroffice\.example\b.* about a price above the purchase order/);
    });
    await step(
      'reviewer',
      `HOS-10560: Decide has no Approve; ${SLIP_ROLES.includes('reviewer') ? `${nameOf('reviewer')} records` : `${nameOf('reviewer')} can’t record its delivery slip (Settings), ${nameOf('admin')} records`} it with the slip attached; the agent checks it again`,
      async () => {
        await openFromDashboard(rita, 'HOS-10560');
        await rita.getByRole('button', { name: 'Decide' }).click();
        await atStep(rita, 'Step 2 of 4', 'Decide');
        const options = await rita.locator('.review-option strong').allTextContents();
        expect.soft(options.join(' | '), 'the reviewer is offered').not.toMatch(/Approve/);
        await openInvoicePage(rita, 'HOS-10560');
        // Who may record a slip is a setting (administrators by default); the form shows only for them.
        const recorder = SLIP_ROLES.includes('reviewer') ? rita : ada;
        if (recorder !== rita) {
          await expect.soft(rita.locator('#inv-slip'), 'no slip form for the reviewer').toHaveCount(0);
          await openInvoicePage(ada, 'HOS-10560');
        }
        const card = recorder.locator('section', { has: recorder.locator('#inv-slip') });
        await card.getByRole('button', { name: 'Record the delivery slip' }).click();
        await expect(card.getByRole('button', { name: 'Record it' }), 'nothing to record without the slip').toBeDisabled();
        await card.getByLabel('Delivery slip file').setInputFiles(SLIP_FILE);
        await card.getByRole('button', { name: 'Record it' }).click();
        const result = recorder.getByText(/^Delivery slip recorded/).first();
        await expect(result).toBeVisible({ timeout: 60000 });
        const text = await result.innerText();
        if (AUTO && TRUSTED) expect.soft(text, 'the agent’s re-check').toContain('Ready to approve now: HOS-10560');
        else if (!AUTO) expect.soft(text, 'no re-check with the automations off').toContain('No waiting invoice was checked again');
        return { note: text };
      },
      { slowOk: true },
    );
    await step('approver', 'HOS-10560: the review shows "Delivery slip recorded by …" with the attached file', async () => {
      await openInvoicePage(priya, 'HOS-10560');
      const who = escapeRe(nameOf(SLIP_ROLES.includes('reviewer') ? 'reviewer' : 'admin'));
      await expect(priya.locator('.documents-notes li[data-kind=delivery_slip]')).toContainText(
        new RegExp(`^Delivery slip recorded by ${who}.*, \\d{1,2} \\w{3} \\d{4} \\(HOS-10560-delivery-slip\\.pdf\\)\\.$`),
      );
      await priya.locator('.documents').getByRole('button', { name: 'Delivery slip' }).click();
      await expect(priya.locator('.document-view')).toContainText('HOS-10560-delivery-slip.pdf', { timeout: 30000 });
    });
    await step('reviewer', `put BG-2026-0951 on hold: "${HOLD_NOTE}"`, async () => {
      await openFromDashboard(rita, 'BG-2026-0951');
      await decide(rita, /Put on hold/, HOLD_NOTE);
      await expect(rita.locator('.review-done')).toContainText(/hold/i);
      await openInvoicePage(rita, 'BG-2026-0951');
      await rita.getByRole('button', { name: /^History \(\d+\)$/ }).click();
      await expect(rita.getByRole('list', { name: 'History' })).toContainText(`Note: ${HOLD_NOTE}`);
    });
    await step('reviewer', 'Supplier emails: the bank-detail email is for a person (no automatic reply)', async () => {
      await screen(rita, 'screen=emails', 'Supplier emails');
      await rita.locator('.simple-sample', { hasText: 'Asks to change bank details' }).click();
      const wizard = rita.locator('.wizard-head');
      const row = rita.locator('.flow-list li', { hasText: 'Updated payment details' }).first();
      await expect(wizard.or(row).first()).toBeVisible({ timeout: 60000 });
      if (!(await wizard.count())) await row.getByRole('button', { name: 'Open' }).click();
      await atStep(rita, 'Step 1 of 4', 'What they asked');
      await rita.getByRole('button', { name: 'Why a person decides' }).click();
      await atStep(rita, 'Step 2 of 4', 'The agent’s reply');
      await expect(rita.locator('.flow')).toContainText('It is never answered here');
      await expect(rita.getByRole('button', { name: 'Open the bank-detail check' })).toBeVisible();
      await expect(rita.locator('#em-reply'), 'no reply is drafted').toHaveCount(0);
    });
    await step('reviewer', 'All invoices: "bluegum" finds Bluegum; More actions and the Ask presets show', async () => {
      await screen(rita, 'screen=invoices', 'Invoices');
      await rita.getByLabel('Search by number or supplier').fill('bluegum');
      const rows = rita.locator('.browse-list li');
      await expect(rows.first()).toBeVisible({ timeout: 30000 });
      const texts = await rows.allInnerTexts();
      expect.soft(texts.length, 'Bluegum invoices found').toBeGreaterThan(0);
      for (const t of texts) expect.soft(t, 'every match is Bluegum').toMatch(/Bluegum/i);
      await rows.first().getByRole('button', { name: 'Open' }).click();
      await expect(rita.getByRole('heading', { name: 'More actions' })).toBeVisible({ timeout: 30000 });
      await expect(rita.locator('.ask-presets').getByRole('button').first()).toBeVisible();
      expect
        .soft(
          await rita
            .locator('.ask-presets')
            .getByRole('button', { name: /^Why is .+ in its current status\?$/ })
            .count(),
          'the "Why is … in its current status?" preset',
        )
        .toBe(1);
    });
    await step(
      'reviewer',
      'Ask "Which invoices are overdue?": real invoice numbers',
      async () => {
        const known = new Set(
          ((await (await rita.context().request.get('/api/invoices?filter=all&limit=200')).json()).items || []).map((i) => i.extracted?.invoiceNumber).filter(Boolean),
        );
        const text = await askAgent(rita, 'Which invoices are overdue?');
        if (AI === 'off' && /The AI was not available to work out the question/.test(text))
          return { skip: 'AI reader off: the agent could not work out the question without the AI and offered its list of questions instead.' };
        const numbers = [...new Set(text.match(/\b[A-Z]{2,4}-(?:\d{4}-)?\d{3,5}\b/g) || [])];
        expect.soft(numbers.length, `the answer names invoices: ${text.slice(0, 200)}`).toBeGreaterThan(0);
        for (const n of numbers) expect.soft(known.has(n), `${n} is a real invoice`).toBeTruthy();
      },
      { slowOk: true },
    );
    await step('reviewer', '?view=full stays in Simple', async () => {
      await visit(rita, '/?view=full', (timeout) => rita.locator('.simple-home h1').waitFor({ timeout }));
      await expect(rita.locator('.view-switch')).toHaveCount(0);
      await expect(rita.locator('.mainnav-item')).toHaveCount(0);
    });
    await step('reviewer', '?screen=reports opens the dashboard', async () => {
      await visit(rita, '/?view=simple&screen=reports', (timeout) => rita.locator('.simple-home h1').waitFor({ timeout }));
      await expect(rita.getByRole('heading', { name: 'Reports' })).toHaveCount(0);
    });
    await step('reviewer', 'Ask about the month-end report: refused, no figures', askRefusal, { slowOk: true });

    // ===== approver =====
    // The sidebar replaced the one-row header; Home must fit a 1280x800 laptop with the decisions in view.
    await step('approver', 'Home fits 1280 x 800: the decisions list is visible without scrolling', async () => {
      await priya.setViewportSize({ width: 1280, height: 800 });
      await home(priya);
      const box = await priya.locator('.cc-decisions').evaluate((e) => {
        const r = e.getBoundingClientRect();
        const row = e.querySelector('tbody tr, .cc-empty');
        return { top: r.top, row: row ? row.getBoundingClientRect().top : null, scrollY: window.scrollY };
      });
      expect.soft(box.scrollY, 'Home opened at the top').toBe(0);
      expect.soft(box.top, `the decisions list starts at ${Math.round(box.top)}px`).toBeLessThan(560);
      expect.soft(box.row, `its first row starts at ${Math.round(box.row)}px`).toBeLessThan(720);
      await priya.setViewportSize(DESKTOP);
    });
    await step('approver', 'the main task is "Ready to approve"', async () => {
      await expect(priya.locator('#cc-decisions-title')).toHaveText(/^Ready to approve( \(\d+\))?$/);
    });
    await step(
      'approver',
      `"Also waiting for you" shows the ${AUTO ? 'agent’s' : 'reviewer’s'} supplier queries`,
      async () => {
        const box = priya.locator('section', { has: priya.locator('#cc-other-title') });
        await expect(box).toBeVisible();
        await expect(box.locator('.simple-card-supplierQueries, .cc-task', { hasText: 'Queries to suppliers' }).first()).toBeVisible();
      },
      { skip: AUTO && !TRUSTED ? `${FLOW}: nobody sent a supplier query (the agent does not email on readings it does not trust).` : null },
    );
    await step('approver', 'BG-2026-0914: Decide offers only Approve and Reject (plus More actions)', async () => {
      await openFromDashboard(priya, 'BG-2026-0914');
      await priya.getByRole('button', { name: 'Decide' }).click();
      await atStep(priya, 'Step 2 of 4', 'Decide');
      const main = (await priya.locator('[role=radiogroup][aria-label="Your decision"] .review-option strong').allTextContents()).map((t) => t.trim());
      expect.soft(main.length, `offered: ${main.join(' | ')}`).toBe(2);
      for (const o of main) expect.soft(o, `offered: ${main.join(' | ')}`).toMatch(/^(Approve|Reject)/);
      await expect.soft(priya.locator('fieldset.review-more legend', { hasText: 'More actions' })).toBeVisible();
    });
    await step('approver', 'approve BG-2026-0914', async () => {
      await priya
        .getByRole('radio', { name: /^Approve/ })
        .first()
        .check();
      await priya.getByRole('button', { name: 'Add a note' }).click();
      await priya.getByRole('button', { name: /^Confirm:/ }).click();
      await atStep(priya, 'Step 4 of 4', 'Done');
      await expect(priya.locator('.review-done')).toContainText(/approved/i);
    });
    await step(
      'admin',
      BG0914_ABOVE
        ? `BG-2026-0914 (AUD 18,029) is above the automatic payment limit (AUD ${LIMIT.toLocaleString('en-AU')}): left for the payer, not an administrator's problem`
        : 'dashboard: BG-2026-0914 is under "Payments the agent couldn’t schedule" (no verified bank details)',
      async () => {
        await home(ada);
        // An alert line above the list, only when there is something the agent could not schedule.
        const card = ada.locator('.cc-unscheduled');
        if (BG0914_ABOVE) {
          await expect(ada.locator('.cc-unscheduled li', { hasText: 'BG-2026-0914' })).toHaveCount(0);
          await openInvoicePage(ada, 'BG-2026-0914');
          await expect(ada.locator('.invoice-page')).toContainText('Above the automatic payment limit');
        } else {
          await expect(card).toBeVisible();
          await card.locator('summary').click();
          await expect(card.locator('li', { hasText: 'BG-2026-0914' })).toContainText(/bank details/i);
        }
      },
      { skip: AUTO ? null : 'Automations off: the agent schedules nothing.' },
    );
    await step('approver', 'approved BG-2026-0914: More actions show Reverse the approval and Reopen (not clicked)', async () => {
      await screen(priya, 'screen=invoices', 'Invoices');
      await priya.getByLabel('Search by number or supplier').fill('BG-2026-0914');
      await priya.locator('.browse-list li', { hasText: 'BG-2026-0914' }).first().getByRole('button', { name: 'Open' }).click();
      const more = priya.locator('section', { has: priya.locator('#inv-more') });
      await expect(more).toBeVisible({ timeout: 30000 });
      await expect.soft(more.getByRole('button', { name: 'Reverse the approval' })).toBeVisible();
      await expect.soft(more.getByRole('button', { name: 'Reopen for review' })).toBeVisible();
    });
    const payRunRow = async (page, number) => {
      await visit(page, '/?view=simple&screen=payments&step=1', (timeout) => atStep(page, 'Step 1 of 4', 'What’s due', timeout));
      await page.getByRole('button', { name: 'Check the warnings' }).click();
      await atStep(page, 'Step 2 of 4', 'Check the warnings');
      await page.getByRole('button', { name: 'Choose what to schedule' }).click();
      await atStep(page, 'Step 3 of 4', 'Schedule');
      return page.locator('.flow-pick', { hasText: number });
    };
    // Before the approver approves Bluegum's new bank details: they are not verified yet.
    await step('payer', 'payment run: a supplier without verified bank details defaults to Cheque (not scheduled)', async () => {
      const row = await payRunRow(sam, 'BG-2026-0914');
      await expect(row).toHaveCount(1);
      await expect(row.locator('select')).toHaveValue('Cheque');
      await expect(row.locator('.cheque-warning')).toContainText(/Bluegum/);
      await home(sam);
    });
    await step('approver', 'approve the Bluegum bank details the admin proposed', async () => {
      await screen(priya, 'screen=suppliers', 'Suppliers');
      await priya.locator('tr, li', { hasText: 'Bluegum' }).getByRole('button').first().click();
      await atStep(priya, 'Step 1 of 4', 'What changed');
      await priya.getByRole('button', { name: 'Verify the details' }).click();
      await atStep(priya, 'Step 2 of 4', 'Verify');
      await priya.locator('#reveal-reason').fill('Checking it against the call-back record.');
      await priya.getByRole('button', { name: 'Show the full details' }).click();
      await priya.getByText('Shown in full for you only').waitFor();
      await priya.getByRole('button', { name: 'Approve or reject' }).click();
      await atStep(priya, 'Step 3 of 4', 'Approve or reject');
      await priya.getByRole('button', { name: 'Approve the new details' }).click();
      await atStep(priya, 'Step 4 of 4', 'Done');
    });
    await step('approver', 'generate a month-end report', async () => {
      await screen(priya, 'screen=reports', 'Reports');
      await priya.getByRole('button', { name: 'Generate report' }).click();
      await priya.locator('.flow-dl').waitFor({ timeout: 120000 });
    });
    await step('approver', 'a past report opens', async () => {
      const open = priya.locator('.reports-past li').getByRole('button', { name: 'Open' });
      if (!(await open.count())) {
        // Only the report just written: write the month before as well, so there is a past one to open.
        const month = priya.getByRole('combobox', { name: 'Month', exact: true });
        const values = await month.locator('option').evaluateAll((os) => os.map((o) => o.value));
        await month.selectOption(values[1]);
        await priya.getByRole('button', { name: 'Generate report' }).click();
        await expect(priya.locator('.reports-past li')).toHaveCount(2, { timeout: 120000 });
      }
      await expect(open.first(), 'a past report other than the one shown').toBeVisible({ timeout: 30000 });
      const label = (
        await priya
          .locator('.reports-past li')
          .filter({ has: priya.getByRole('button', { name: 'Open' }) })
          .first()
          .locator('strong')
          .innerText()
      ).trim();
      await open.first().click();
      await expect(priya.locator('#rp-month')).toContainText(label, { timeout: 30000 });
      await expect(priya.locator('.flow-dl')).toBeVisible();
    });
    await step('approver', 'no CSV download in Simple view', async () => {
      await expect(priya.getByRole('button', { name: /CSV/ })).toHaveCount(0);
      await expect(priya.getByRole('link', { name: /CSV/ })).toHaveCount(0);
    });

    // ===== separation of duties: what the admin approves, the admin can't pay =====
    await step('admin', 'approve BG-2026-0977 (as the administrator)', async () => {
      await openFromDashboard(ada, 'BG-2026-0977');
      await decide(ada, /^Approve/, 'Checked against the purchase order.');
      await expect(ada.locator('.review-done')).toContainText(/approved/i);
    });
    await step(
      'admin',
      'payment run: BG-2026-0977 is not offered to the admin who approved it',
      async () => {
        const row = await payRunRow(ada, 'BG-2026-0977');
        await expect(row).toHaveCount(1);
        await expect(row.locator('input[type=checkbox]')).toBeDisabled();
        await expect(row).toContainText('Can’t be scheduled now');
      },
      { skip: AUTO ? 'Automations on: the agent scheduled it as soon as it was approved (next step).' : null },
    );
    await step(
      'admin',
      'BG-2026-0977: the agent scheduled the payment by EFT (not the admin who approved it)',
      async () => {
        const id = (await statusCounts()).items.find((i) => i.extracted?.invoiceNumber === 'BG-2026-0977')?._id;
        const inv = await readInvoice(ada, id);
        expect.soft(inv.status, 'BG-2026-0977 status').toBe('payment_pending');
        expect
          .soft(
            (inv.automation?.done || []).map((d) => d.kind),
            'what the agent did',
          )
          .toContain('scheduled');
        const trail = (await (await ada.context().request.get(`/api/audit?subjectId=${id}&limit=100`)).json()).items || [];
        const scheduled = trail.find((e) => e.to === 'payment_pending');
        expect.soft(scheduled?.actor, 'recorded as scheduled by').toBe('Agent');
        await openInvoicePage(ada, 'BG-2026-0977', 'Payment scheduled');
        await expect(agentDone(ada)).toContainText(/Done by the agent: Payment of .+ scheduled by EFT/);
      },
      { skip: AUTO ? null : 'Automations off: a payer schedules it.' },
    );

    // ===== payer =====
    await step('payer', 'payment run: what’s due and the warnings', async () => {
      await visit(sam, '/?view=simple&screen=payments&step=1', (timeout) => atStep(sam, 'Step 1 of 4', 'What’s due', timeout));
      await expect(sam.locator('.flow')).toContainText('BG-2026-0914');
      await sam.getByRole('button', { name: 'Check the warnings' }).click();
      await atStep(sam, 'Step 2 of 4', 'Check the warnings');
      await expect.soft(sam.locator('.flow-item').first()).toBeVisible();
      await expect.soft(sam.locator('.flow')).toContainText(/Bluegum/);
      if (BG0914_ABOVE)
        await expect
          .soft(sam.locator('.flow-item', { hasText: 'BG-2026-0914' }), 'the payer sees why the agent left it')
          .toContainText('Not scheduled by the agent: Above the automatic payment limit');
    });
    await step(`payer`, AUTO ? 'payment run: BG-2026-0977 is not in it (the agent scheduled it)' : 'payment run: BG-2026-0977 is offered to the payer', async () => {
      await sam.getByRole('button', { name: 'Choose what to schedule' }).click();
      await atStep(sam, 'Step 3 of 4', 'Schedule');
      if (AUTO) await expect(sam.locator('.flow-pick', { hasText: 'BG-2026-0977' })).toHaveCount(0);
      else await expect(sam.locator('.flow-pick', { hasText: 'BG-2026-0977' }).locator('input[type=checkbox]')).toBeEnabled();
    });
    await step('payer', `schedule ${AUTO ? 'BG-2026-0914 (the one the agent couldn’t)' : 'both'} by EFT (bank details approved)`, async () => {
      for (const number of AUTO ? ['BG-2026-0914'] : ['BG-2026-0914', 'BG-2026-0977']) {
        const row = sam.locator('.flow-pick', { hasText: number });
        await expect(row.locator('input[type=checkbox]')).toBeChecked();
        const method = row.locator('select');
        if ((await method.inputValue()) !== 'EFT') await method.selectOption('EFT');
        await expect(method, `${number} method`).toHaveValue('EFT');
        await expect.soft(row.locator('.cheque-warning'), `${number}: no cheque warning`).toHaveCount(0);
      }
      await sam.getByRole('button', { name: /^Schedule \d+ payments?$/ }).click();
      await atStep(sam, 'Step 4 of 4', 'Done');
      const done = (await sam.locator('.flow-results li').allInnerTexts()).join(' | ');
      expect.soft(done, 'scheduled').toMatch(/BG-2026-0914/);
      expect.soft(done, 'nothing refused').not.toMatch(/Not scheduled/);
    });
    await step('payer', 'a scheduled payment shows Reschedule and Cancel (not clicked)', async () => {
      await screen(sam, 'screen=scheduled', 'Scheduled payments');
      const row = sam.locator('.flow-list li', { hasText: 'BG-2026-0914' }).first();
      await expect(row).toBeVisible({ timeout: 30000 });
      await row.getByRole('button', { name: 'Open' }).click();
      await expect.soft(sam.getByRole('button', { name: 'Reschedule' })).toBeVisible({ timeout: 30000 });
      await expect.soft(sam.getByRole('button', { name: 'Cancel the payment' })).toBeVisible();
    });
    await step('admin', 'Full view Payments: Run due payments now', async () => {
      await fullView(ada, 'Payments');
      await ada.getByRole('button', { name: 'Run due payments now' }).click();
      await expect(ada.getByText(/Submitted \d+, completed \d+/)).toBeVisible({ timeout: 60000 });
    });
    await step('payer', 'reconciliation: confirm one line (or auto-matched), mark one "Not this one", leave one', async () => {
      await screen(sam, 'screen=reconcile', 'Bank reconciliation');
      await sam.waitForTimeout(800);
      const sample = sam.getByRole('button', { name: /sample statement/i });
      if (await sample.count()) await sample.click();
      const line = sam.locator('.flow-line');
      await line.waitFor({ timeout: 60000 });
      // Lines the agent matched by itself need nobody: count them from the statement.
      const statements = (await (await sam.context().request.get('/api/statements?limit=50')).json()).items || [];
      let auto = 0;
      for (const st of statements) {
        const d = (await (await sam.context().request.get(`/api/statements/${st._id}`)).json()).statement;
        auto += (d?.lines || []).filter((l) => l.status === 'matched').length;
      }
      const want = { confirm: true, dismiss: true, leave: true };
      for (let i = 0; i < 8 && (want.confirm || want.dismiss || want.leave) && (await line.count()); i += 1) {
        const before = await line.innerText();
        const confirm = sam.getByRole('button', { name: /^Confirm: / });
        if (want.confirm && (await confirm.count())) {
          await sam.fill('#rl-note', 'Matches the payment on the statement.');
          await confirm.click();
          want.confirm = false;
        } else if (want.dismiss) {
          await sam.fill('#rl-note', 'Not this invoice: checked against the remittance.');
          await sam.getByRole('button', { name: 'Not this one' }).click();
          want.dismiss = false;
        } else {
          await sam.getByRole('button', { name: 'Leave for later' }).click();
          want.leave = false;
        }
        await expect.poll(async () => ((await line.count()) ? line.innerText() : 'done'), { timeout: 30000 }).not.toBe(before);
      }
      expect.soft({ dismiss: want.dismiss, leave: want.leave }, 'marked one "Not this one" and left one').toEqual({ dismiss: false, leave: false });
      if (want.confirm) {
        // Nothing waiting with a suggestion: fine when the agent matched the lines itself.
        expect.soft(auto, 'no line to confirm, so the matching ones were matched automatically').toBeGreaterThan(0);
        return { note: `Auto-matched ${auto} line${auto === 1 ? '' : 's'}; nothing left to confirm. "Not this one" and "Leave for later" were done.` };
      }
      return { note: `Confirmed one; auto-matched ${auto} line${auto === 1 ? '' : 's'}.` };
    });
    const historyList = sam.locator('.cc-decisions');
    const historyLoaded = async () => expect(historyList.getByText('Loading the payments…')).toHaveCount(0, { timeout: 30000 });
    await step('payer', 'payment history shows paid payments', async () => {
      // The demo month's two cheque payments are marked paid by bank reconciliation (the
      // statement shows the cheques cleared), so this comes after the statement is in.
      await screen(sam, 'screen=payment-history', 'Payment history');
      await historyLoaded();
      await expect(historyList.locator('.flow-list li').first(), 'Completed lists the paid payments').toBeVisible();
      await expect(historyList.locator('.flow-list li').first()).toContainText('Completed');
    });
    await step('payer', 'payment history: BG-2026-0914 paid once its slot comes', async () => {
      if (await historyList.locator('.flow-list li', { hasText: 'BG-2026-0914' }).count()) return;
      // Not paid yet: a bank payment goes in its business-day slot, and Run due payments pays only what is due.
      await sam.getByLabel('Status').selectOption('queued');
      await historyLoaded();
      const queued = historyList.locator('.flow-list li', { hasText: 'BG-2026-0914' });
      await expect(queued, 'BG-2026-0914 is neither Completed nor Scheduled').toHaveCount(1);
      const when = (await queued.innerText()).match(/for (\d{1,2} \w{3} \d{4})/)?.[1];
      return { skip: `Not paid yet: BG-2026-0914 is scheduled for ${when || 'a later slot'} (the next payment slot), so Run due payments left it queued.` };
    });
    await step('payer', '?screen=reports opens the dashboard', async () => {
      await visit(sam, '/?view=simple&screen=reports', (timeout) => sam.locator('.simple-home h1').waitFor({ timeout }));
      await expect(sam.getByRole('heading', { name: 'Reports' })).toHaveCount(0);
    });
    await step('payer', 'Ask about the month-end report: refused, no figures', askRefusal, { slowOk: true });

    await step(
      'admin',
      'dashboard: "Handled by the agent today" counts what it did in this run',
      async () => {
        await home(ada);
        const card = ada.locator('.cc-agent-today');
        await expect(card).toBeVisible();
        const count = async (key) => Number(await card.locator(`li[data-count=${key}] strong`).innerText());
        const got = {
          scheduled: await count('scheduled'),
          duplicates: await count('duplicates'),
          emailed: await count('emailed'),
          released: await count('released'),
          unmatched: await count('unmatched'),
        };
        // In this run: BG-2026-0977 scheduled; the SCP-7731 sample rejected as a copy; with trusted
        // readings, HOS-10560 released. The demo month's own work is dated in the demo month, so it
        // is not "today". CPS-0412 (pasted, unknown supplier) is rejected as unmatched only when its
        // reading is trusted, which the rules reader's reading of it is not, so it is not counted on.
        expect.soft(got.scheduled, 'payments scheduled').toBeGreaterThanOrEqual(1);
        expect.soft(got.duplicates, 'rejected as duplicates').toBeGreaterThanOrEqual(1);
        if (TRUSTED) {
          expect.soft(got.released, 'ready to approve after a re-check').toBeGreaterThanOrEqual(1);
        }
        return {
          note: `Today: ${Object.entries(got)
            .map(([k, v]) => `${k} ${v}`)
            .join(', ')}.`,
        };
      },
      { skip: AUTO ? null : 'Automations off: the agent handles nothing on its own.' },
    );

    // ===== admin: the report CSV, the mailbox, the outbox (before the demo month is reloaded) =====
    await step('admin', 'Full view month-end report: the CSV starts with Section,Item,Value', async () => {
      await fullView(ada, 'Month-end report');
      const button = ada.getByRole('button', { name: 'Download figures (CSV)' });
      await button.waitFor({ timeout: 30000 });
      const [download] = await Promise.all([ada.waitForEvent('download'), button.click()]);
      const csv = fs.readFileSync(await download.path(), 'utf8');
      expect(csv.startsWith('Section,Item,Value'), `the CSV starts with: ${csv.slice(0, 40)}`).toBeTruthy();
      await home(ada);
    });
    const mailboxSkip = LOCAL ? null : 'Skipped: this deployment has no mailbox (not localhost).';
    await step(
      'admin',
      'Check the mailbox now: one email imported and read',
      async () => {
        const control = async (what, body = {}) => {
          const r = await fetch(`${MAILBOX}/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          if (!r.ok) throw new Error(`simulated mailbox ${what}: ${r.status}`);
        };
        try {
          await control('connect');
        } catch {
          throw new Error('the simulated mailbox is not running (node scripts/simulated-mailbox-server.mjs server)');
        }
        await control('clear');
        // A filename of this run's own, so its import can be told from any earlier one.
        const filename = `HOS-10482-november-${Date.now()}.pdf`;
        await control('add', { file: path.resolve(E2E_DIR, '..', 'samples', 'clean.pdf'), filename });
        await startAdd(ada);
        await ada.getByRole('button', { name: 'Check the mailbox now' }).click();
        const one = ada.getByText('One new invoice came in by email.');
        const none = ada.getByText('No new invoices.');
        await expect(one.or(none).first()).toBeVisible({ timeout: READ_TIMEOUT });
        if (await none.count()) {
          // The server's scheduled poll (every INGESTION_POLL_MINUTES) may have imported it first.
          const items = (await (await ada.context().request.get('/api/ingestion/items?limit=20')).json()).items || [];
          const item = items.find((i) => i.filename === filename);
          expect(item, `"No new invoices", and ${filename} was not imported at all`).toBeTruthy();
          expect(item.status, `${filename}: ${item.reason || ''}`).toBe('imported');
          expect(item.invoice?.number).toBe('HOS-10482');
          return { note: `The scheduled mailbox poll imported ${filename} (HOS-10482) before "Check the mailbox now" was pressed, so the button found nothing new.` };
        }
        await ada.getByRole('button', { name: 'See the result' }).click();
        await atStep(ada, 'Step 3 of 3', 'The result');
        await expect(ada.locator('.simple-mail-line')).toHaveCount(1);
        await expect(ada.locator('.simple-mail-line').first()).toContainText('Invoice HOS-10482');
      },
      { skip: mailboxSkip, slowOk: true },
    );
    await step('admin', 'nothing was sent to a real supplier', async () => {
      const req = ada.context().request;
      const notices = await (await req.get('/api/payment-notices')).json();
      const server = notices.delivery;
      expect.soft(setupProblem(server), 'the server’s email setup').toBeNull();
      const emails = (notices.items || []).filter((n) => n.status === 'sent' || n.delivery?.mode).map((n) => ({ what: 'payment notice', to: n.to, delivery: n.delivery }));
      // Every supplier query of every invoice, whoever sent it (the agent or a person).
      const { items } = await statusCounts();
      const queries = {};
      for (const i of items) {
        const disputes = await (await req.get(`/api/invoices/${i._id}/disputes`)).json();
        queries[i._id] = (disputes.items || []).filter((d) => d.sentAt || d.delivery);
        for (const d of queries[i._id]) emails.push({ what: `supplier query about ${d.invoiceNumber}`, to: d.to, delivery: d.delivery });
      }
      for (const e of emails) expect.soft(deliveryProblem(e, server), e.what).toBeNull();
      const how = server?.mode === 'test_recipient' ? 'delivered to the test recipient' : 'kept in the simulated outbox';
      const note = `${emails.length} email${emails.length === 1 ? '' : 's'} checked: ${how}.`;
      // The supplier query: the reviewer's on the SCP-7731 sample, or (automations on) the agent's on HOS-10517.
      if (AUTO && !TRUSTED) return { note: `${note} ${FLOW}: no supplier query was expected.` };
      const queried = AUTO ? items.find((i) => i.extracted?.invoiceNumber === 'HOS-10517')?._id : scpId;
      expect(queried, AUTO ? 'HOS-10517 is in the demo month' : 'the SCP-7731 sample was added').toBeTruthy();
      expect.soft(queries[queried]?.length ?? 0, 'the supplier query was sent').toBeGreaterThan(0);
      return { note };
    });

    // ===== recovery: Load demo month again mid-run =====
    let reloadMs = null;
    let refreshMs = null;
    await step(
      'admin',
      'recovery: Load demo month again, refresh all four, counts reset',
      async () => {
        await home(ada);
        const t0 = Date.now();
        await loadDemoMonth(ada);
        reloadMs = Date.now() - t0;
        await agentFinished(ada);
        const t1 = Date.now();
        await Promise.all(Object.values(people).map(({ page }) => home(page)));
        refreshMs = Date.now() - t1;
        for (const p of [rita, priya]) await expect.soft(p.locator('.cc-table tbody tr'), `${roleOf(p)}: invoices to decide`).toHaveCount(ROWS);
        const { items, by } = await statusCounts();
        expect.soft(by, 'invoices by status after the reload').toEqual(DEMO_STATUSES);
        const numbers = items.map((i) => i.extracted?.invoiceNumber);
        for (const n of ['CPS-0412', 'HOS-10999']) expect.soft(numbers, `${n} (added in this run) is gone`).not.toContain(n);
        return { note: `Load demo month took ${(reloadMs / 1000).toFixed(1)} s; refreshing all four took ${(refreshMs / 1000).toFixed(1)} s.` };
      },
      { slowOk: true },
    );
    await step(
      'reviewer',
      'two people on one invoice: the approver approves, the reviewer sees it changed',
      async () => {
        await openFromDashboard(rita, 'BG-2026-0914');
        await rita.getByRole('button', { name: 'Decide' }).click();
        await atStep(rita, 'Step 2 of 4', 'Decide');
        await rita
          .getByRole('radio', { name: /Put on hold/ })
          .first()
          .check();
        await rita.getByRole('button', { name: 'Add a note' }).click();
        await rita.fill('#review-note', 'On hold: checking the licence count.');
        await openFromDashboard(priya, 'BG-2026-0914');
        await decide(priya, /^Approve/);
        await rita.getByRole('button', { name: /^Confirm:/ }).click();
        await expect(rita.getByRole('alert').filter({ hasText: 'This invoice changed; here’s the latest.' })).toBeVisible({ timeout: 30000 });
        await atStep(rita, 'Step 1 of 4', 'What the agent found');
      },
      { allow: /status of 409/ },
    );

    // ===== phone (390 px): the approver =====
    await step('approver', 'phone: Home, no sideways page scroll; the menu button opens the sidebar and Escape closes it', async () => {
      await priya.setViewportSize(PHONE);
      await home(priya);
      await noSideScroll(priya);
      await expect(priya.locator('.shell-side')).toBeHidden();
      const menu = priya.getByRole('button', { name: 'Open the menu' });
      await menu.click();
      await expect(priya.locator('.shell-side')).toBeVisible();
      await expect(priya.locator('.cc-nav-item', { hasText: 'Month-end report' })).toBeVisible();
      await priya.keyboard.press('Escape');
      await expect(priya.locator('.shell-side')).toBeHidden();
      await expect(menu).toBeFocused();
      await noSideScroll(priya);
    });
    await step('approver', 'phone: approve BG-2026-0977 end to end, no sideways page scroll', async () => {
      const row = priya.locator('[data-invoice="BG-2026-0977"]');
      await row.getByRole('button', { name: 'Review' }).click();
      await atStep(priya, 'Step 1 of 4', 'What the agent found');
      await noSideScroll(priya);
      await priya.getByRole('button', { name: 'Decide' }).click();
      await atStep(priya, 'Step 2 of 4', 'Decide');
      await noSideScroll(priya);
      await priya
        .getByRole('radio', { name: /^Approve/ })
        .first()
        .check();
      await priya.getByRole('button', { name: 'Add a note' }).click();
      await noSideScroll(priya);
      await priya.getByRole('button', { name: /^Confirm:/ }).click();
      await atStep(priya, 'Step 4 of 4', 'Done');
      await expect(priya.locator('.review-done')).toContainText(/approved/i);
      await noSideScroll(priya);
    });
    await step('approver', 'phone: no sideways page scroll on Invoices, Suppliers, Reconciliation, Reports', async () => {
      for (const [query, heading] of [
        ['screen=invoices', 'Invoices'],
        ['screen=suppliers', 'Suppliers'],
        ['screen=reconcile', 'Bank reconciliation'],
        ['screen=reports', 'Reports'],
      ]) {
        await screen(priya, query, heading);
        await priya.waitForTimeout(500);
        await noSideScroll(priya, heading);
      }
      await priya.setViewportSize(DESKTOP);
    });

    // ===== final checks =====
    await step('admin', 'every screen loaded on the first try', async () => {
      expect.soft(record.retries.length, record.retries.map((r) => `${r.role} ${r.step}: ${r.what}`).join('; ')).toBe(0);
    });
    await step('admin', 'no HTTP 5xx or failed requests during the rehearsal', async () => {
      const bad = record.issues.filter((i) => /^(HTTP 5|Request failed)/.test(i.what));
      expect.soft(bad.length, bad.map((i) => `${i.role} ${i.step}: ${i.what}`).join('; ')).toBe(0);
    });
  } finally {
    // Traces and videos are kept only when something failed.
    const failed = testInfo.errors.length > 0 || record.steps.some((s) => s.status === 'fail');
    for (const [role, { context }] of Object.entries(people)) {
      const trace = testInfo.outputPath(`trace-${role}.zip`);
      await context.tracing.stop(failed ? { path: trace } : {}).catch(() => {});
      const video = context.pages()[0]?.video();
      await context.close().catch(() => {});
      if (failed) {
        if (fs.existsSync(trace)) await testInfo.attach(`trace (${role})`, { path: trace, contentType: 'application/zip' });
        const file = await video?.path().catch(() => null);
        if (file && fs.existsSync(file)) await testInfo.attach(`video (${role})`, { path: file, contentType: 'video/webm' });
      } else {
        fs.rmSync(testInfo.outputPath(`video-${role}`), { recursive: true, force: true });
      }
    }
    const out = writeReports(record, { base: ORIGIN, date: DATE, startedAt, ai: AI });
    await testInfo.attach('rehearsal summary (Markdown)', { path: out.mdFile, contentType: 'text/markdown' });
    console.log(`\nRehearsal: ${record.steps.length} steps, ${out.failed} failed. ${path.relative(process.cwd(), out.mdFile)} and ${path.relative(process.cwd(), out.htmlFile)}`);
  }
});
