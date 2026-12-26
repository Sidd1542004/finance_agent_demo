// The Simple mode demo path (docs/demo-script.md), end to end in a real browser.
// Fails on any console error, page error or HTTP 5xx; saves every step at desktop
// (1280 px) and phone (390 px) width.
//
// Local only, on a throwaway database (never Production, never server/.env's database):
//   1. a local MongoDB, and the API with DEMO_MODE=true, SUPPLIER_EMAIL_MODE=outbox,
//      MONGODB_URI=mongodb://127.0.0.1:<port>/<throwaway db> (set in the shell; dotenv
//      does not override it) and CORS_ORIGINS=http://localhost:4173, started with a
//      simulated mailbox: `node scripts/simulated-mailbox-server.mjs server`;
//   2. `node scripts/simple-demo-seed.mjs server` (same shell): the demo accounts and a fresh demo month;
//   3. the built client: `npm run build --prefix client && npx --prefix client vite preview --port 4173`;
//   4. Playwright (not a project dependency): `npm i playwright@1.57.0` in a scratch folder, copy
//      this file there and run `node demo-path.mjs <repo>/docs/screenshots`.
//
//   reviewer: Home -> Add an invoice (sample) -> Review SCP-7731 -> Ask the supplier -> Send (outbox)
//             -> review HOS-10517 -> Put on hold (hold is a reviewer action)
//   approver: Home -> review BG-2026-0914 (the clean, large invoice) -> Approve
//   admin:    propose Bluegum's bank details (payer/admin only); approver checks and approves them;
//   payer:    the payment run (4 steps), scheduled payments, reconciliation; approver Reports
//             (Generate report);
//             reviewer supplier emails, the review wizard's History and More actions
//   then:     the invoices page (search, status), an invoice page (More actions, Ask presets), Ask from any
//             screen, suppliers read-only (reviewer), pasting an invoice, Process again on an email,
//             payment history and reports (approver), statements and suppliers (payer)
//   admin:    Add an invoice -> Check the mailbox now (one email: imported and read), again (No new invoices)
//   every role: only the administrator sees the Simple / Full switch; ?view=full brings others to Simple
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:4173';
const MAILBOX = 'http://127.0.0.1:4010'; // the simulated mailbox's control (scripts/simulated-mailbox-server.mjs)
const OUT = process.argv[2];
fs.mkdirSync(OUT, { recursive: true });
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
// A full-page screenshot draws the sticky Back/Next bar where the screen was; put it at the end instead.
const FLAT = '.wizard-nav { position: static !important; }';
const problems = [];
const shots = [];
let n = 0;

const browser = await chromium.launch();
async function signIn(email) {
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  page.on('console', (m) => m.type() === 'error' && problems.push(`console (${email}): ${m.text()}`));
  page.on('pageerror', (e) => problems.push(`page error (${email}): ${e.message}`));
  page.on('response', (r) => r.status() >= 500 && problems.push(`HTTP ${r.status()} ${r.url()}`));
  await page.goto(BASE);
  await page.fill('#l-email', email);
  await page.fill('#l-password', 'demo password 2026');
  await page.click('button[type=submit]');
  await page.locator('.simple-home h1').waitFor();
  return page;
}
async function shot(page, name) {
  n += 1;
  const base = `${String(n).padStart(2, '0')}-${name}`;
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${OUT}/${base}-desktop.png`, fullPage: true, style: FLAT });
  await page.setViewportSize(PHONE);
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${OUT}/${base}-phone.png`, fullPage: true, style: FLAT });
  await page.setViewportSize(DESKTOP);
  shots.push(base);
  console.log(`shot ${base}`);
}
// Wait until the wizard shows this step: "Step 2 of 4" above the step's name.
const atStep = (page, where, name) =>
  page
    .locator('.wizard-head')
    .filter({ hasText: where })
    .filter({ has: page.locator('.wizard-step-heading', { hasText: name }) })
    .waitFor();
// As the demo script says: Home -> Review now -> "Skip: next invoice" until the title names it.
const reviewBySkipping = async (page, number) => {
  if (!(await page.locator('.simple-home h1').count())) await page.getByRole('button', { name: '← Back to my tasks' }).click();
  await page.getByRole('button', { name: 'Review all in order' }).click();
  for (let skips = 0; skips < 12; skips += 1) {
    await atStep(page, 'Step 1 of 4', 'What the agent found');
    const title = await page.locator('.wizard-title').textContent();
    if (title.includes(number)) return skips;
    await page.getByRole('button', { name: /^Skip: next invoice/ }).click();
    await page.waitForFunction((t) => document.querySelector('.wizard-title')?.textContent !== t, title);
  }
  throw new Error(`${number} not reached by skipping`);
};

// ----- the dashboard, for each role, on the fresh month -----
for (const [who, email] of [
  ['reviewer', 'rita@demo.example'],
  ['approver', 'priya@demo.example'],
  ['payer', 'sam@demo.example'],
  ['admin', 'ada@demo.example'],
]) {
  const page = await signIn(email);
  await page.locator('.cc-figures').waitFor();
  const nav = (await page.locator('.cc-nav-label').allTextContents()).join(' | ');
  const rows = await page.locator('.cc-table tbody tr').count();
  console.log(`dashboard ${who}: nav [${nav}], ${rows} decision rows`);
  await shot(page, `dashboard-${who}`);
  // Full view is for administrators: only they see the switch; ?view=full brings anyone else to Simple.
  const switches = await page.locator('.view-switch').count();
  if ((who === 'admin') !== (switches === 1)) problems.push(`${who}: ${switches} Simple / Full switch(es)`);
  if (who !== 'admin') {
    await page.goto(`${BASE}/?view=full`);
    await page.locator('.simple-home h1').waitFor();
    if (await page.locator('.view-switch').count()) problems.push(`${who}: the switch shows after ?view=full`);
    console.log(`${who}: ?view=full -> ${new URL(page.url()).search}`);
  }
  await page.context().close();
}

// ----- reviewer -----
const rita = await signIn('rita@demo.example');
await shot(rita, 'reviewer-home');
await rita.locator('.cc-hello').getByRole('button', { name: 'Add an invoice' }).click();
await atStep(rita, 'Step 1 of 3', 'Choose an invoice');
await shot(rita, 'add-choose');
await rita.locator('.simple-sample', { hasText: 'Bills for more than was delivered' }).click();
await rita.getByRole('button', { name: 'See the result' }).waitFor({ timeout: 90000 });
await shot(rita, 'add-agent-checks');
await rita.getByRole('button', { name: 'See the result' }).click();
await atStep(rita, 'Step 3 of 3', 'The result');
console.log('add result:', await rita.locator('.simple-result-sentence').textContent());
await shot(rita, 'add-result');
await rita.getByRole('button', { name: 'Review now' }).click();
await atStep(rita, 'Step 1 of 4', 'What the agent found');
console.log('review title:', await rita.locator('.wizard-title').textContent());
console.log('review sentence:', await rita.locator('.review-sentence').textContent());
await shot(rita, 'review-scp-found');
await rita.getByRole('button', { name: 'Decide' }).click();
await atStep(rita, 'Step 2 of 4', 'Decide');
console.log('reviewer options (SCP-7731):', (await rita.locator('.review-option strong').allTextContents()).join(' | '));
await rita.getByRole('radio', { name: /Ask the supplier/ }).check();
await rita.getByRole('button', { name: 'Draft query to supplier' }).click();
await rita.getByText('Query to supplier: draft').waitFor({ timeout: 30000 });
console.log('draft label:', await rita.locator('.dispute-label').textContent());
await shot(rita, 'ask-supplier-draft');
await rita.locator('.dispute').getByRole('button', { name: 'Send', exact: true }).click();
await rita.getByText('Query to supplier: sent').waitFor({ timeout: 30000 });
console.log('sent:', await rita.locator('.dispute-sent p').first().textContent());
console.log('outbox note:', await rita.locator('.dispute-sent .hint').first().textContent());
await shot(rita, 'ask-supplier-sent-outbox');
console.log('skips to HOS-10517 (reviewer):', await reviewBySkipping(rita, 'HOS-10517'));
await shot(rita, 'review-hos-found');
await rita.getByRole('button', { name: 'Decide' }).click();
await rita.getByRole('radio', { name: /Put on hold/ }).check();
await shot(rita, 'review-hos-decide-hold');
await rita.getByRole('button', { name: 'Add a note' }).click();
await rita.fill('#review-note', 'On hold: asking the supplier to confirm the chair price.');
await shot(rita, 'review-hos-note');
await rita.getByRole('button', { name: /Confirm: Put on hold/ }).click();
await atStep(rita, 'Step 4 of 4', 'Done');
console.log('hold done:', (await rita.locator('.review-done').innerText()).replace(/\n+/g, ' '));
await shot(rita, 'review-hos-done');

// ----- approver -----
const priya = await signIn('priya@demo.example');
// The invoice added today must not shrink "Handled by the agent" to one invoice.
const handled = (await priya.locator('[data-figure=handled]').innerText()).replace(/\n+/g, ' ');
console.log('handled (after adding one today):', handled);
if (!/\b10 invoices read and checked/.test(handled)) problems.push(`"Handled by the agent" changed after adding an invoice: ${handled}`);
await shot(priya, 'approver-home');
console.log('skips to BG-2026-0914 (approver):', await reviewBySkipping(priya, 'BG-2026-0914'));
await shot(priya, 'review-bg-found');
await priya.getByRole('button', { name: 'Decide' }).click();
console.log('approver options (BG-2026-0914):', (await priya.locator('.review-option strong').allTextContents()).join(' | '));
await priya
  .getByRole('radio', { name: /^Approve/ })
  .first()
  .check();
await shot(priya, 'review-bg-decide-approve');
await priya.getByRole('button', { name: 'Add a note' }).click();
await shot(priya, 'review-bg-note');
await priya.getByRole('button', { name: /Confirm: Approve/ }).click();
await atStep(priya, 'Step 4 of 4', 'Done');
console.log('approve done:', (await priya.locator('.review-done').innerText()).replace(/\n+/g, ' '));
await shot(priya, 'review-bg-done');

// ----- payer: the payment run, scheduled payments, bank details, reconciliation -----
const sam = await signIn('sam@demo.example');
console.log('payer tasks:', (await sam.locator('.cc-task').allTextContents()).join(' | '));
await shot(sam, 'payer-home');
// Propose new bank details: Bluegum is not verified. Ada (admin) proposes them; proposing is
// for payers and admins, and someone else (Priya) approves.
const adaBank = await signIn('ada@demo.example');
await adaBank.goto(`${BASE}/?view=simple&screen=propose-bank&abn=36600733916`);
await atStep(adaBank, 'Step 1 of 3', 'The new details');
await adaBank.getByLabel('Account name').fill('Bluegum IT Services (SIMULATED)');
await adaBank.getByLabel('BSB').fill('999-003');
await adaBank.getByLabel('Account number').fill('33916001');
await shot(adaBank, 'propose-1-details');
await adaBank.getByRole('button', { name: 'Where they came from' }).click();
await atStep(adaBank, 'Step 2 of 3', 'Where they came from');
await adaBank.locator('textarea').first().fill('Confirmed by phone with Bluegum accounts on the number in our records.');
await shot(adaBank, 'propose-2-source');
await adaBank.getByRole('button', { name: 'Submit for approval' }).click();
await atStep(adaBank, 'Step 3 of 3', 'Submitted');
await shot(adaBank, 'propose-3-submitted');

// ----- approver: the bank-detail check, reports -----
const priya2 = await signIn('priya@demo.example');
await priya2.locator('.cc-nav-item', { hasText: 'Suppliers' }).click();
await priya2.getByRole('heading', { name: 'Suppliers' }).waitFor();
await shot(priya2, 'suppliers');
await priya2.locator('tr, li', { hasText: 'Bluegum' }).getByRole('button').first().click();
await atStep(priya2, 'Step 1 of 4', 'What changed');
await shot(priya2, 'bankchange-1-what-changed');
await priya2.getByRole('button', { name: 'Verify the details' }).click();
await atStep(priya2, 'Step 2 of 4', 'Verify');
await priya2.locator('#reveal-reason').fill('Checking it against the call-back record.');
await priya2.getByRole('button', { name: 'Show the full details' }).click();
await priya2.getByText('Shown in full for you only').waitFor();
await shot(priya2, 'bankchange-2-verify');
await priya2.getByRole('button', { name: 'Approve or reject' }).click();
await atStep(priya2, 'Step 3 of 4', 'Approve or reject');
await shot(priya2, 'bankchange-3-decide');
await priya2.getByRole('button', { name: 'Approve the new details' }).click();
await atStep(priya2, 'Step 4 of 4', 'Done');
await shot(priya2, 'bankchange-4-done');
// The payment run, now that Bluegum's bank details are verified.
await sam.goto(`${BASE}/?view=simple&screen=payments&step=1`);
await atStep(sam, 'Step 1 of 4', 'What’s due');
console.log('payment run:', await sam.locator('.flow-lead').first().innerText());
await shot(sam, 'payrun-1-whats-due');
await sam.getByRole('button', { name: 'Check the warnings' }).click();
await atStep(sam, 'Step 2 of 4', 'Check the warnings');
console.log('warnings:', (await sam.locator('.flow-item').allInnerTexts()).map((x) => x.replace(/\n+/g, ' ')).join(' | '));
await shot(sam, 'payrun-2-warnings');
await sam.getByRole('button', { name: 'Choose what to schedule' }).click();
await atStep(sam, 'Step 3 of 4', 'Schedule');
await shot(sam, 'payrun-3-schedule');
await sam.getByRole('button', { name: /^Schedule \d+ payments?$/ }).click();
await atStep(sam, 'Step 4 of 4', 'Done');
const scheduled = (await sam.locator('.flow-results li').allInnerTexts()).map((x) => x.replace(/\n+/g, ' '));
console.log('scheduled:', scheduled.join(' | '));
if (!scheduled.length || scheduled.some((x) => /Not scheduled/.test(x))) problems.push(`payment run: ${scheduled.join(' | ') || 'nothing scheduled'}`);
await shot(sam, 'payrun-4-done');
await sam.getByRole('button', { name: 'See scheduled payments' }).click();
await sam.getByRole('heading', { name: 'Scheduled payments' }).waitFor();
await shot(sam, 'scheduled-list');
await sam.locator('.flow-list li').first().getByRole('button').first().click();
await sam.getByRole('button', { name: 'Reschedule' }).click();
await shot(sam, 'scheduled-reschedule');
await sam.locator('.flow-form').getByRole('button', { name: 'Back' }).click();
await sam.getByRole('button', { name: 'Cancel the payment' }).click();
await shot(sam, 'scheduled-cancel-note');
await sam.locator('.flow-form').getByRole('button', { name: 'Back' }).click();

// Bank reconciliation: one line at a time.
await sam.goto(`${BASE}/?view=simple&screen=reconcile`);
await sam.getByRole('heading', { name: 'Bank reconciliation' }).waitFor();
await sam.waitForTimeout(800);
const sampleBtn = sam.getByRole('button', { name: /sample statement/i });
if (await sampleBtn.count()) await sampleBtn.click();
await sam.locator('.flow-line').waitFor({ timeout: 60000 });
await shot(sam, 'reconcile-1-line');
await sam.getByRole('button', { name: 'Leave for later' }).click();
await sam.waitForTimeout(400);
await shot(sam, 'reconcile-2-next-line');

await priya2.locator('.cc-nav-item', { hasText: 'Month-end report' }).click();
await priya2.getByRole('heading', { name: 'Reports' }).waitFor();
await priya2.getByRole('heading', { name: 'Daily summary' }).waitFor();
await shot(priya2, 'reports');
// Generate report: the existing month-end report service (POST /api/reports).
await priya2.getByRole('button', { name: 'Generate report' }).click();
await priya2.locator('.flow-dl').waitFor({ timeout: 120000 });
console.log('month-end report:', (await priya2.locator('#rp-month').innerText()).trim());
await shot(priya2, 'reports-generated');

// ----- reviewer: supplier emails, More actions and History -----
const rita2 = await signIn('rita@demo.example');
await rita2.goto(`${BASE}/?view=simple&screen=emails`);
await rita2.getByRole('heading', { name: 'Supplier emails' }).waitFor();
await shot(rita2, 'emails-list');
await rita2.getByRole('button', { name: /Disputes a late payment/ }).click();
await atStep(rita2, 'Step 1 of 4', 'What they asked');
await shot(rita2, 'email-1-what-they-asked');
await rita2.locator('.wizard-nav').getByRole('button').last().click();
await atStep(rita2, 'Step 2 of 4', 'The agent’s reply');
await shot(rita2, 'email-2-reply');
await rita2.getByRole('button', { name: 'Decide' }).click();
await atStep(rita2, 'Step 3 of 4', 'Send or pass on');
await shot(rita2, 'email-3-send-or-pass');
await rita2.getByRole('button', { name: /Pass to a person/ }).click();
await atStep(rita2, 'Step 4 of 4', 'Done');
await shot(rita2, 'email-4-done');
await rita2.goto(`${BASE}/?view=simple&screen=emails`);
await rita2.getByRole('button', { name: /Asks to change bank details/ }).click();
await atStep(rita2, 'Step 1 of 4', 'What they asked');
await rita2.locator('.wizard-nav').getByRole('button').last().click();
await atStep(rita2, 'Step 2 of 4', 'The agent’s reply');
await shot(rita2, 'email-bank-request-never-answered');

await rita2.goto(`${BASE}/?view=simple`);
await rita2.locator('.simple-home h1').waitFor();
await reviewBySkipping(rita2, 'SCP-7731');
await rita2.getByRole('button', { name: /History/ }).click();
await rita2.locator('.review-history li').first().waitFor();
await shot(rita2, 'review-history');
await rita2.locator('.wizard-nav').getByRole('button', { name: 'Decide' }).click();
await atStep(rita2, 'Step 2 of 4', 'Decide');
await rita2.locator('.review-more').scrollIntoViewIfNeeded();
await shot(rita2, 'review-more-actions');

// ----- Simple covers the rest: the invoices page, an invoice page, Ask, pasting an invoice -----
await rita2.locator('.cc-nav-item', { hasText: 'Invoices' }).click();
await rita2.getByRole('heading', { name: 'All invoices' }).waitFor();
await rita2.locator('.browse-list li').first().waitFor();
await shot(rita2, 'invoices-all');
await rita2.getByLabel('Search by number or supplier').fill('bluegum');
await rita2.locator('.browse-list li').first().waitFor();
console.log('search bluegum:', (await rita2.locator('.browse-list li').allInnerTexts()).map((x) => x.replace(/\n+/g, ' ')).join(' | '));
await shot(rita2, 'invoices-search');
await rita2.getByLabel('Search by number or supplier').fill('');
await rita2.getByLabel('Status').selectOption('waiting');
await rita2.locator('.browse-list li').first().getByRole('button', { name: 'Open' }).click();
await rita2.getByRole('heading', { name: 'More actions' }).waitFor();
await shot(rita2, 'invoice-page-reviewer');
await rita2.locator('.ask-presets button').first().click();
await rita2.locator('.ask-question').waitFor();
await rita2.waitForTimeout(3000);
await shot(rita2, 'invoice-page-ask');
await rita2.getByRole('button', { name: 'Ask the agent' }).click();
await rita2.locator('.ask-drawer').waitFor();
await shot(rita2, 'ask-from-any-screen');
await rita2.getByRole('button', { name: 'Close' }).click();
await rita2.locator('.cc-nav-item', { hasText: 'Suppliers' }).click();
await rita2.getByRole('heading', { name: 'Suppliers' }).waitFor();
if (await rita2.getByRole('button', { name: /Propose|Check the change|See the change/ }).count()) problems.push('reviewer: suppliers page offers a change');
await shot(rita2, 'suppliers-reviewer-read-only');
await rita2.goto(`${BASE}/?view=simple&screen=add`);
await atStep(rita2, 'Step 1 of 3', 'Choose an invoice');
await rita2
  .locator('#simple-paste-text')
  .fill(
    'TAX INVOICE\nCoastal Print Services\nABN 12 345 678 901\nInvoice number: CPS-0412\nInvoice date: 2026-12-18\nDue date: 2027-01-17\nBusiness cards, 500 x 2 @ 45.00 = 90.00\nSubtotal: 90.00\nGST: 9.00\nTotal: 99.00 AUD',
  );
await shot(rita2, 'add-paste-text');
await rita2.getByRole('button', { name: 'Add this text' }).click();
await rita2.getByRole('button', { name: 'See the result' }).waitFor({ timeout: 90000 });
await rita2.getByRole('button', { name: 'See the result' }).click();
await atStep(rita2, 'Step 3 of 3', 'The result');
await shot(rita2, 'add-paste-result');
// Supplier emails: Process again.
await rita2.goto(`${BASE}/?view=simple&screen=emails`);
await rita2.getByRole('button', { name: /Asks to change bank details/ }).click();
await atStep(rita2, 'Step 1 of 4', 'What they asked');
await rita2.getByRole('button', { name: /^Process again/ }).click();
await rita2.getByText('Processed again').waitFor({ timeout: 60000 });
await shot(rita2, 'email-process-again');

// Approver: an approved invoice's More actions (nothing is done), payment history, reports.
await priya2.locator('.cc-nav-item', { hasText: 'Invoices' }).click();
await priya2.getByRole('heading', { name: 'All invoices' }).waitFor();
await priya2.getByLabel('Status').selectOption('paying');
await priya2.locator('.browse-list li').first().getByRole('button', { name: 'Open' }).click();
await priya2.getByRole('heading', { name: 'More actions' }).waitFor();
console.log('approver More actions:', (await priya2.locator('.flow-buttons-column button').allTextContents()).join(' | '));
await shot(priya2, 'invoice-page-approver-more-actions');
await priya2.locator('.cc-nav-item', { hasText: 'Payments' }).click();
await priya2.getByRole('heading', { name: 'Scheduled payments' }).waitFor();
await priya2.getByRole('button', { name: 'Payment history' }).click();
await priya2.getByRole('heading', { name: 'Payment history' }).waitFor();
await priya2.getByLabel('Status').selectOption('queued');
await priya2.locator('.flow-list li').first().waitFor();
await priya2.locator('.flow-list li').first().getByRole('button', { name: 'Details' }).click();
await priya2.locator('#ph-detail').filter({ hasNotText: 'Details' }).waitFor();
await shot(priya2, 'payment-history-approver');
await priya2.locator('.cc-nav-item', { hasText: 'Month-end report' }).click();
await priya2.getByRole('heading', { name: 'Past reports' }).waitFor();
await shot(priya2, 'reports-month-and-past');

// Payer: bank statements (upload or paste, process again) and suppliers.
await sam.locator('.cc-nav-item', { hasText: 'Bank reconciliation' }).click();
await sam.getByRole('heading', { name: 'Bank statements' }).waitFor();
await sam.getByRole('heading', { name: 'Bank statements' }).scrollIntoViewIfNeeded();
await shot(sam, 'statements-payer');
await sam.locator('.cc-nav-item', { hasText: 'Suppliers' }).click();
await sam.getByRole('heading', { name: 'Suppliers' }).waitFor();
await shot(sam, 'suppliers-payer');

// ----- administrator: Check the mailbox now (the simulated mailbox) -----
// One email arrives with an invoice PDF; the check imports it and the agent reads it.
// Checked again: nothing new.
const control = (what, body = {}) =>
  fetch(`${MAILBOX}/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => {
    if (!r.ok) throw new Error(`simulated mailbox ${what}: ${r.status} ${await r.text()}`);
    return r.json();
  });
await control('connect');
await control('clear');
// OUT is <repo>/docs/screenshots, so the repository's sample PDF is two folders up.
await control('add', { file: path.resolve(OUT, '..', '..', 'samples', 'clean.pdf'), filename: 'HOS-10482-november.pdf' });
const ada = await signIn('ada@demo.example');
await ada.locator('.cc-hello').getByRole('button', { name: 'Add an invoice' }).click();
await atStep(ada, 'Step 1 of 3', 'Choose an invoice');
await ada.getByRole('button', { name: 'Check the mailbox now' }).waitFor();
await shot(ada, 'mailbox-choose');
await ada.getByRole('button', { name: 'Check the mailbox now' }).click();
await ada.getByText('One new invoice came in by email.').waitFor({ timeout: 90000 });
await ada.getByRole('button', { name: 'See the result' }).waitFor();
await shot(ada, 'mailbox-agent-checks');
await ada.getByRole('button', { name: 'See the result' }).click();
await atStep(ada, 'Step 3 of 3', 'The result');
const imported = await ada.locator('.simple-mail-line').allTextContents();
console.log('mailbox result:', imported.join(' | '));
if (!(imported.length === 1 && /HOS-10482-november\.pdf: Invoice HOS-10482/.test(imported[0])))
  problems.push(`mailbox: expected one imported invoice, got ${imported.join(' | ')}`);
await shot(ada, 'mailbox-result');
await ada.getByRole('button', { name: 'Add another' }).click();
await ada.getByRole('button', { name: 'Check the mailbox now' }).click();
await atStep(ada, 'Step 3 of 3', 'The result');
const again = await ada.locator('.simple-mail-line').allTextContents();
console.log('mailbox again:', again.join(' | '));
if (again.join() !== 'No new invoices.') problems.push(`mailbox again: expected "No new invoices.", got ${again.join(' | ')}`);
await shot(ada, 'mailbox-nothing-new');

await browser.close();
fs.writeFileSync(
  `${OUT}/README.md`,
  `# Simple mode demo path: screenshots\n\nTaken by the Playwright run of the demo path on a fresh demo month (local database, no AI key, simulated bank and outbox only). Each step at desktop (1280 px) and phone (390 px) width.\n\n${shots.map((s) => `- ${s}: [desktop](${s}-desktop.png), [phone](${s}-phone.png)`).join('\n')}\n`,
);
console.log(problems.length ? `PROBLEMS:\n${problems.join('\n')}` : `no console errors; ${shots.length} steps, ${shots.length * 2} screenshots`);
process.exit(problems.length ? 1 : 0);
