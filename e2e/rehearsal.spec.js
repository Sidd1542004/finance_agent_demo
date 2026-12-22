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
import { E2E_DIR, accounts, extraHeaders, httpCredentials, isLocal } from './lib/env.js';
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
  async function step(role, name, fn, { hard = false, page = people[role]?.page, skip = null } = {}) {
    return test.step(`${role}: ${name}`, async () => {
      record.begin(role, name);
      if (skip) {
        const n = record.add({ role, step: name, status: 'skip', what: [skip], shot: null });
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
          record.add({ role, step: name, status: 'fail', what: [clean(e.message)], shot: null });
          throw e;
        }
        what.push(clean(e.message));
        expect.soft(null, `${role}: ${name}: ${clean(e.message)}`).toBeTruthy();
      }
      for (const e of testInfo.errors.slice(errorsBefore)) if (!what.some((w) => clean(e.message).includes(w))) what.push(clean(e.message));
      for (const i of record.issues.slice(issuesBefore)) what.push(i.what);
      const failed = testInfo.errors.length > errorsBefore || record.issues.length > issuesBefore;
      if (outcome?.skip && !failed) what.push(outcome.skip);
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
      record.add({ role, step: name, status, what: [...new Set(what)], shot });
    });
  }

  // ----- helpers on a page -----
  const home = async (page) => {
    await page.goto('/?view=simple');
    await page.locator('.simple-home h1').waitFor({ timeout: 90000 });
  };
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
  const startAdd = async (page) => {
    await page.goto('/?view=simple&screen=add');
    await atStep(page, 'Step 1 of 3', 'Choose an invoice', 60000);
  };
  const noSideScroll = async (page) => {
    const [scroll, width] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
    expect.soft(scroll, `page is ${scroll}px wide in a ${width}px window (sideways scroll)`).toBeLessThanOrEqual(width);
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
    await page.goto('/?view=full');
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
            extraHTTPHeaders: extraHeaders(),
            httpCredentials: httpCredentials(),
            recordVideo: { dir: testInfo.outputPath(`video-${role}`), size: DESKTOP },
          });
          const res = await context.request.post('/api/auth/login', {
            data: { email: acc[role].email, password: acc[role].password },
            headers: { 'x-foa-request': '1', origin: ORIGIN },
          });
          if (!res.ok()) throw new Error(`${role} could not sign in (HTTP ${res.status()})`);
          // Tracing starts after sign-in, so the password is never in a trace.
          await context.tracing.start({ screenshots: true, snapshots: true, title: role });
          const page = await context.newPage();
          page.on('console', (m) => m.type() === 'error' && record.problem(role, `Console error: ${m.text().slice(0, 300)}`));
          page.on('pageerror', (e) => record.problem(role, `Page error: ${e.message.slice(0, 300)}`));
          page.on('response', (r) => r.status() >= 500 && record.problem(role, `HTTP ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`));
          people[role] = { context, page };
          await home(page);
        },
        { hard: true, page: null },
      );
    }
    const { admin: { page: ada } = {}, reviewer: { page: rita } = {}, approver: { page: priya } = {}, payer: { page: sam } = {} } = people;

    // ===== admin setup =====
    await step(
      'admin',
      'Load demo month',
      async () => {
        ada.once('dialog', (d) => d.accept());
        await ada.getByRole('button', { name: 'Load demo month' }).click();
        await expect(ada.getByRole('button', { name: 'Load demo month' })).toBeEnabled({ timeout: 10 * 60000 });
        await home(ada);
        await expect(ada.locator('.cc-table tbody tr')).toHaveCount(7, { timeout: 30000 });
      },
      { hard: true },
    );
    for (const role of ['reviewer', 'approver', 'payer']) await home(people[role].page);

    await step('admin', 'Simple / Full switch is shown', async () => {
      await expect(ada.locator('.view-switch')).toHaveCount(1);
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
      await ada.goto(`/?view=simple&screen=propose-bank&abn=${BLUEGUM}`);
      await atStep(ada, 'Step 1 of 3', 'The new details', 60000);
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
    await step('reviewer', 'nav has no Payments, Reconciliation or Reports', async () => {
      const nav = await rita.locator('.cc-nav-item').allTextContents();
      for (const item of ['Payments', 'Reconciliation', 'Reports']) expect.soft(nav, `nav: ${nav.join(' | ')}`).not.toContain(item);
    });
    await step('reviewer', '7 invoices to decide', async () => {
      await expect.soft(rita.locator('.cc-table tbody tr')).toHaveCount(7);
      await expect.soft(rita.locator('[data-figure=waiting]')).toContainText('7 invoices');
    });
    let scpTotal = null;
    await step('reviewer', 'add a sample: SCP-7731 is read', async () => {
      const samples = await (await rita.context().request.get('/api/samples')).json();
      scpTotal = samples.find((s) => s.id === 'quantity-variance')?.total;
      await startAdd(rita);
      await rita.locator('.simple-sample', { hasText: 'Bills for more than was delivered' }).click();
      expectRead(await addAndWait(rita), { supplier: /Southern Cross Pallets/i, number: 'SCP-7731', total: scpTotal });
    });
    await step('reviewer', 'SCP-7731 review shows ordered 12, delivered 10, billed 12', async () => {
      await rita.getByRole('button', { name: 'Review now' }).click();
      await atStep(rita, 'Step 1 of 4', 'What the agent found');
      await expect(rita.locator('.wizard-title')).toContainText('SCP-7731');
      const row = rita.locator('.review-table tbody tr').first();
      await expect(row.locator('td').nth(1)).toHaveText('12');
      await expect(row.locator('td').nth(2)).toHaveText('10');
      await expect(row.locator('td').nth(3)).toHaveText('12');
    });
    await step('reviewer', 'SCP-7731 Decide has no Approve', async () => {
      await rita.getByRole('button', { name: 'Decide' }).click();
      await atStep(rita, 'Step 2 of 4', 'Decide');
      const options = await rita.locator('.review-option strong').allTextContents();
      expect.soft(options.join(' | '), 'the reviewer is offered').not.toMatch(/Approve/);
      expect.soft(options.join(' | ')).toMatch(/Ask the supplier/);
    });
    await step('reviewer', 'draft the supplier query: AUD 84.70', async () => {
      await rita.getByRole('radio', { name: /Ask the supplier/ }).check();
      await rita.getByRole('button', { name: 'Draft query to supplier' }).click();
      await rita.getByText('Query to supplier: draft').waitFor({ timeout: 60000 });
      await expect(rita.locator('.dispute')).toContainText('84.70');
    });
    await step('reviewer', 'send the supplier query', async () => {
      await rita.locator('.dispute').getByRole('button', { name: 'Send', exact: true }).click();
      await rita.getByText('Query to supplier: sent').waitFor({ timeout: 30000 });
    });
    await step('reviewer', 'paste invoice text: CPS-0412 is read', async () => {
      await startAdd(rita);
      await rita
        .locator('#simple-paste-text')
        .fill(
          'TAX INVOICE\nCoastal Print Services\nABN 12 345 678 901\nInvoice number: CPS-0412\nInvoice date: 2026-12-18\nDue date: 2027-01-17\nBusiness cards, 500 x 2 @ 45.00 = 90.00\nSubtotal: 90.00\nGST: 9.00\nTotal: 99.00 AUD',
        );
      await rita.getByRole('button', { name: 'Add this text' }).click();
      expectRead(await addAndWait(rita), { supplier: /Coastal Print/i, number: 'CPS-0412', total: 99 });
    });
    await step('reviewer', 'upload a PDF: HOS-10999 is read', async () => {
      await startAdd(rita);
      await rita.getByLabel('Invoice file').setInputFiles(path.join(E2E_DIR, 'fixtures', 'rehearsal-invoice.pdf'));
      await rita.getByRole('button', { name: 'Add this file' }).click();
      expectRead(await addAndWait(rita), { supplier: /Harbour Office Supplies/i, number: 'HOS-10999', total: 264 });
    });
    await step('reviewer', 'put HOS-10517 on hold with a note', async () => {
      await openFromDashboard(rita, 'HOS-10517');
      await decide(rita, /Put on hold/, 'On hold: asking the supplier to confirm the chair price.');
      await expect(rita.locator('.review-done')).toContainText(/hold/i);
    });
    await step('reviewer', '?view=full stays in Simple', async () => {
      await rita.goto('/?view=full');
      await rita.locator('.simple-home h1').waitFor({ timeout: 60000 });
      await expect(rita.locator('.view-switch')).toHaveCount(0);
      await expect(rita.locator('.mainnav-item')).toHaveCount(0);
    });
    await step('reviewer', '?screen=reports opens the dashboard', async () => {
      await rita.goto('/?view=simple&screen=reports');
      await rita.locator('.simple-home h1').waitFor({ timeout: 60000 });
      await expect(rita.getByRole('heading', { name: 'Reports' })).toHaveCount(0);
    });
    await step('reviewer', 'Ask about the month-end report: refused, no figures', askRefusal);

    // ===== approver =====
    await step('approver', 'header is one row at 1280 px', async () => {
      await home(priya);
      const height = await priya
        .locator('header')
        .first()
        .evaluate((e) => e.getBoundingClientRect().height);
      expect.soft(height, `header is ${height}px tall`).toBeLessThanOrEqual(80);
    });
    await step('approver', 'approve BG-2026-0914', async () => {
      await openFromDashboard(priya, 'BG-2026-0914');
      await decide(priya, /^Approve/);
      await expect(priya.locator('.review-done')).toContainText(/approved/i);
    });
    await step('approver', 'approve the Bluegum bank details the admin proposed', async () => {
      await priya.goto('/?view=simple&screen=suppliers');
      await priya.getByRole('heading', { name: 'Suppliers' }).waitFor();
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
      await priya.goto('/?view=simple&screen=reports');
      await priya.getByRole('heading', { name: 'Reports' }).waitFor();
      await priya.getByRole('button', { name: 'Generate report' }).click();
      await priya.locator('.flow-dl').waitFor({ timeout: 120000 });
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
    const payRunRow = async (page, number) => {
      await page.goto('/?view=simple&screen=payments&step=1');
      await atStep(page, 'Step 1 of 4', 'What’s due', 60000);
      await page.getByRole('button', { name: 'Check the warnings' }).click();
      await atStep(page, 'Step 2 of 4', 'Check the warnings');
      await page.getByRole('button', { name: 'Choose what to schedule' }).click();
      await atStep(page, 'Step 3 of 4', 'Schedule');
      return page.locator('.flow-pick', { hasText: number });
    };
    await step('admin', 'payment run: BG-2026-0977 is not offered to the admin who approved it', async () => {
      const row = await payRunRow(ada, 'BG-2026-0977');
      await expect(row).toHaveCount(1);
      await expect(row.locator('input[type=checkbox]')).toBeDisabled();
      await expect(row).toContainText('Can’t be scheduled now');
    });

    // ===== payer =====
    await step('payer', 'payment run: what’s due and the warnings', async () => {
      await sam.goto('/?view=simple&screen=payments&step=1');
      await atStep(sam, 'Step 1 of 4', 'What’s due', 60000);
      await expect(sam.locator('.flow')).toContainText('BG-2026-0914');
      await sam.getByRole('button', { name: 'Check the warnings' }).click();
      await atStep(sam, 'Step 2 of 4', 'Check the warnings');
      await expect.soft(sam.locator('.flow-item').first()).toBeVisible();
      await expect.soft(sam.locator('.flow')).toContainText(/Bluegum/);
    });
    await step('payer', 'payment run: BG-2026-0977 is offered to the payer', async () => {
      await sam.getByRole('button', { name: 'Choose what to schedule' }).click();
      await atStep(sam, 'Step 3 of 4', 'Schedule');
      await expect(sam.locator('.flow-pick', { hasText: 'BG-2026-0977' }).locator('input[type=checkbox]')).toBeEnabled();
    });
    await step('payer', 'schedule by EFT (bank details approved)', async () => {
      for (const number of ['BG-2026-0914', 'BG-2026-0977']) {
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
    await step('admin', 'Full view Payments: Run due payments now', async () => {
      await fullView(ada, 'Payments');
      await ada.getByRole('button', { name: 'Run due payments now' }).click();
      await expect(ada.getByText(/Submitted \d+, completed \d+/)).toBeVisible({ timeout: 60000 });
    });
    await step('payer', 'reconcile one statement line', async () => {
      await sam.goto('/?view=simple&screen=reconcile');
      await sam.getByRole('heading', { name: 'Bank reconciliation' }).waitFor();
      await sam.waitForTimeout(800);
      const sample = sam.getByRole('button', { name: /sample statement/i });
      if (await sample.count()) await sample.click();
      const line = sam.locator('.flow-line');
      await line.waitFor({ timeout: 60000 });
      const before = await line.innerText();
      const confirm = sam.getByRole('button', { name: /^Confirm: / });
      if (await confirm.count()) await confirm.click();
      else await sam.getByRole('button', { name: 'Leave for later' }).click();
      await expect.poll(async () => ((await line.count()) ? line.innerText() : 'done'), { timeout: 30000 }).not.toBe(before);
    });
    const historyList = sam.locator('.cc-decisions');
    const historyLoaded = async () => expect(historyList.getByText('Loading the payments…')).toHaveCount(0, { timeout: 30000 });
    await step('payer', 'payment history shows paid payments', async () => {
      // The demo month's two cheque payments are marked paid by bank reconciliation (the
      // statement shows the cheques cleared), so this comes after the statement is in.
      await sam.goto('/?view=simple&screen=payment-history');
      await sam.getByRole('heading', { name: 'Payment history' }).waitFor();
      await historyLoaded();
      await expect(historyList.locator('.flow-list li').first(), 'Completed lists the paid payments').toBeVisible();
      await expect(historyList.locator('.flow-list li').first()).toContainText('Completed');
    });
    await step('payer', 'payment history: BG-2026-0914 paid once its slot comes', async () => {
      const list = historyList;
      const loaded = historyLoaded;
      if (await list.locator('.flow-list li', { hasText: 'BG-2026-0914' }).count()) return;
      // Not paid yet: a bank payment goes in its business-day slot, and Run due payments pays only what is due.
      await sam.getByLabel('Status').selectOption('queued');
      await loaded();
      const queued = list.locator('.flow-list li', { hasText: 'BG-2026-0914' });
      await expect(queued, 'BG-2026-0914 is neither Completed nor Scheduled').toHaveCount(1);
      const when = (await queued.innerText()).match(/for (\d{1,2} \w{3} \d{4})/)?.[1];
      return { skip: `Not paid yet: BG-2026-0914 is scheduled for ${when || 'a later slot'} (the next payment slot), so Run due payments left it queued.` };
    });
    await step('payer', '?screen=reports opens the dashboard', async () => {
      await sam.goto('/?view=simple&screen=reports');
      await sam.locator('.simple-home h1').waitFor({ timeout: 60000 });
      await expect(sam.getByRole('heading', { name: 'Reports' })).toHaveCount(0);
    });
    await step('payer', 'Ask about the month-end report: refused, no figures', askRefusal);

    // ===== phone (390 px): the approver =====
    await step('approver', 'phone: dashboard, no sideways scroll', async () => {
      await priya.setViewportSize(PHONE);
      await home(priya);
      await noSideScroll(priya);
    });
    await step('approver', 'phone: a review wizard, no sideways scroll', async () => {
      await priya.locator('.cc-table tbody tr, .cc-decision').first().getByRole('button', { name: 'Review' }).click();
      await atStep(priya, 'Step 1 of 4', 'What the agent found');
      await noSideScroll(priya);
      await priya.setViewportSize(DESKTOP);
    });

    // ===== final checks =====
    await step('admin', 'Full view month-end report: the CSV starts with Section,Item,Value', async () => {
      await fullView(ada, 'Month-end report');
      const button = ada.getByRole('button', { name: 'Download figures (CSV)' });
      await button.waitFor({ timeout: 30000 });
      const [download] = await Promise.all([ada.waitForEvent('download'), button.click()]);
      const csv = fs.readFileSync(await download.path(), 'utf8');
      expect(csv.startsWith('Section,Item,Value'), `the CSV starts with: ${csv.slice(0, 40)}`).toBeTruthy();
      await ada.goto('/?view=simple');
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
        await control('add', { file: path.resolve(E2E_DIR, '..', 'samples', 'clean.pdf'), filename: 'HOS-10482-november.pdf' });
        await startAdd(ada);
        await ada.getByRole('button', { name: 'Check the mailbox now' }).click();
        await ada.getByText('One new invoice came in by email.').waitFor({ timeout: READ_TIMEOUT });
        await ada.getByRole('button', { name: 'See the result' }).click();
        await atStep(ada, 'Step 3 of 3', 'The result');
        await expect(ada.locator('.simple-mail-line')).toHaveCount(1);
        await expect(ada.locator('.simple-mail-line').first()).toContainText('Invoice HOS-10482');
      },
      { skip: mailboxSkip },
    );
    await step('admin', 'no HTTP 5xx during the rehearsal', async () => {
      const fives = record.issues.filter((i) => /^HTTP 5/.test(i.what));
      expect.soft(fives.length, fives.map((i) => `${i.role} ${i.step}: ${i.what}`).join('; ')).toBe(0);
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
