# Demo rehearsal (Playwright Test)

An automated run-through of the Simple view demo (`docs/demo-script.md`): four people
signed in at once (admin, reviewer, approver, payer), the same steps as the demo, and one
report with every failure in it. A failed check is recorded and the run goes on; only a
failed sign-in or **Load demo month** stops it.

**It deletes everything**: the first step is Load demo month. It refuses to start unless
`BASE` is `localhost` (not port 4000) or a Vercel Preview URL (`…-git-…` or a deployment
hash, ending in `.vercel.app`), and unless the server says Load demo month is allowed there
(so never on Production, with `APP_ENV=production`, or with `DEMO_MODE` off).

## 1. Install (once)

```sh
cd e2e
npm install
npx playwright install chromium
```

`@playwright/test` is a dependency of `e2e/` only; the app's dependencies don't change.

## 2. Fill in the accounts

Copy `.env.rehearsal.example` to `.env.rehearsal` (git ignores it) and fill in one account
per role on the site you rehearse. The reviewer, approver and payer must be three different
people. Optional:

- `REHEARSAL_ACCESS_PASSWORD`: the site's `ACCESS_PASSWORD`, if it has one.
- `VERCEL_BYPASS_TOKEN`: if the Preview has Vercel Deployment Protection, the "Protection
  Bypass for Automation" secret (Project Settings → Deployment Protection). It is sent as
  `x-vercel-protection-bypass`, with `x-vercel-set-bypass-cookie: true`.

Passwords are never printed. Sign-in goes through the API before tracing starts, so no
password is in a trace, screenshot or video.

## 3. Run it

```sh
BASE=https://<project>-git-<branch>-<team>.vercel.app npm run rehearse          # headless
BASE=http://localhost:4100 npm run rehearse:headed                                # watch it run
```

On Windows PowerShell: `$env:BASE = 'https://…'; npm run rehearse`.

A local run (AI reader off) takes 5 to 8 minutes. On a Preview with the AI reader on,
allow 15 to 20: Load demo month (twice) and each invoice read take longer (up to a minute each).

With the AI reader off, a few checks are marked **skipped** with the reason, not failed:
BG-2026-0914 and BG-2026-0977 show "Check how it was read" instead of "Ready to approve",
and Ask "Which invoices are overdue?" needs the AI to work out the question.

The server must have **`SEGREGATE_DUTIES=true`**, as the demo assumes ("Approver can also pay:
No"). It is off by default, and then two checks fail.

**Locally**, start a separate demo server on a throwaway database first (never your own
server on port 4000, never `server/.env`'s database), with the simulated mailbox so the
mailbox check runs too:

```sh
MONGODB_URI=mongodb://127.0.0.1:27017/foa_rehearsal PORT=4100 DEMO_MODE=true SEGREGATE_DUTIES=true SUPPLIER_EMAIL_MODE=outbox \
  node scripts/simulated-mailbox-server.mjs server
MONGODB_URI=mongodb://127.0.0.1:27017/foa_rehearsal node scripts/simple-demo-seed.mjs server   # the four demo accounts
```

The seed script makes `ada@`, `rita@`, `priya@` and `sam@demo.example` with the password
`demo password 2026`. On a Preview there is no mailbox: that check is marked skipped.

## 4. Read the results

Everything goes to `e2e/results/` (git ignores it):

- `rehearsal-<date>.md`: the **Issues** table (# | Role | Screen and step | What happened |
  Severity | Screenshot), Severity left empty for you; then the skipped steps, the slow
  steps (over 10 s, Load demo month and AI reading excepted), any screen that needed a
  second try, the passed steps, and every step with its time.
- `rehearsal-<date>.html`: every step's desktop screenshot on one page, labelled with role,
  step, time and PASS / FAIL / SKIP (and SLOW), failures first. Open it in a browser and skim.
- `shots/`: the screenshots themselves.
- Playwright's HTML report: `npm run report` (or open `results/html-report/index.html`).
  When anything failed, it has each role's trace and video and the failing steps'
  screenshots.

Console errors, page errors, HTTP 5xx responses and failed API requests are listed in the
Issues table under the step they happened in. A screen that is not ready in time is loaded
once more, and listed under "Screens that needed a second try".

## What it checks

In this order:

- **Admin:** Load demo month; the Simple / Full switch; Settings show the delivery slip rule
  on; "Approver can also pay" is No; proposes Bluegum's bank details.
- **What the agent found** (dashboard): CPS-0388 unknown supplier, invalid ABN; HOS-10482
  possible duplicate; BG-2026-0951 no purchase order; HOS-10560 no delivery slip yet;
  HOS-10517 price above the order; BG-2026-0914 and BG-2026-0977 ready to approve; the
  sample SCP-7731 the reviewer adds is a possible duplicate (the demo month has its own
  SCP-7731), and that preloaded SCP-7731 shows 12 / 10 / 12, billed for more than
  delivered; SCP-7790 rejected for GST (Invoices page).
- **Reviewer:** no switch; no Payments, Reconciliation or Reports; 7 invoices to decide; adds
  a sample, pasted text and a PDF (`fixtures/rehearsal-invoice.pdf`), checking what was read
  (supplier, number, total); SCP-7731 shows 12 / 10 / 12 and its delivery slip opens; Decide
  has no Approve; drafts and sends the supplier query (AUD 84.70); holds HOS-10517 with a
  note; the bank-detail email in Supplier emails goes to a person (no reply drafted); All
  invoices search "bluegum", More actions and the Ask presets; Ask "Which invoices are
  overdue?" names real invoices; `?view=full` stays Simple; `?screen=reports` opens the
  dashboard; Ask about the month-end report is refused with no figures.
- **Approver:** the header is one row at 1280 px; "Also waiting for you" shows the supplier
  query; Decide offers only Approve and Reject (plus More actions); approves BG-2026-0914,
  whose More actions then show Reverse the approval and Reopen (not clicked); approves the
  bank details; generates a month-end report and opens a past one; no CSV button.
- **Payer, before the bank details are approved:** Bluegum defaults to Cheque, with the
  warning (nothing scheduled).
- **Separation of duties:** the admin approves BG-2026-0977; the admin's payment run can't
  schedule it, the payer's can.
- **Payer:** the payment run's warnings; schedules by EFT; a scheduled payment shows
  Reschedule and Cancel (not clicked); admin Run due payments; reconciliation: confirm one
  line (or, when none waits with a suggestion, the lines the agent matched by itself are
  counted: "auto-matched N lines"), "Not this one" on one, leave one; payment history shows paid; `?screen=reports` opens
  the dashboard; the Ask refusal.
- **Admin:** the Full view report CSV starts with `Section,Item,Value`; (locally) Check the
  mailbox now (if the server's scheduled poll imported the email first, the step checks
  that import instead and says so); nothing was sent to a real supplier
  (emails stay in the simulated outbox, or go only to the server's `TEST_EMAIL_RECIPIENT`).
- **Recovery:** Load demo month again mid-run, all four back to the dashboard (both times are
  in the report), the counts reset; then two people on one invoice: the approver approves
  while the reviewer is deciding, and the reviewer is told it changed.
- **Phone (390 px), the approver:** the dashboard, the nav row scrolls sideways, approves
  BG-2026-0977 end to end, and Invoices, Suppliers, Reconciliation and Reports, with no
  sideways page scroll anywhere.
- **Final:** every screen loaded on the first try; no HTTP 5xx or failed requests.
