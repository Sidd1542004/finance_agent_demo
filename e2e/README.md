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

A local run (AI reader off) takes about 4 minutes. On a Preview with the AI reader on,
allow 10 to 15: Load demo month and each invoice read take longer (up to a minute each).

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
  Severity | Screenshot), Severity left empty for you, then the skipped and passed steps.
- `rehearsal-<date>.html`: every step's desktop screenshot on one page, labelled with role,
  step and PASS / FAIL, failures first. Open it in a browser and skim.
- `shots/`: the screenshots themselves.
- Playwright's HTML report: `npm run report` (or open `results/html-report/index.html`).
  When anything failed, it has each role's trace and video and the failing steps'
  screenshots.

Console errors, page errors and HTTP 5xx responses are listed in the Issues table under the
step they happened in.

## What it checks

- **Admin:** Load demo month; the Simple / Full switch; Settings show the delivery slip rule
  on; "Approver can also pay" is No; proposes Bluegum's bank details; at the end, the Full
  view report CSV starts with `Section,Item,Value`, and (locally) Check the mailbox now.
- **Reviewer:** no switch; no Payments, Reconciliation or Reports; 7 invoices to decide; adds
  a sample, pasted text and a PDF (`fixtures/rehearsal-invoice.pdf`), checking what was read
  (supplier, number, total); SCP-7731 shows 12 / 10 / 12; Decide has no Approve; drafts and
  sends the supplier query (AUD 84.70); holds HOS-10517 with a note; `?view=full` stays
  Simple; `?screen=reports` opens the dashboard; Ask about the month-end report is refused
  with no figures.
- **Approver:** the header is one row at 1280 px; approves BG-2026-0914 and the bank details;
  generates a month-end report; no CSV button in Simple view.
- **Separation of duties:** the admin approves BG-2026-0977; the admin's payment run can't
  schedule it, the payer's can.
- **Payer:** the payment run's warnings; schedules by EFT; admin Run due payments; payment
  history shows paid; reconciles one statement line; `?screen=reports` opens the dashboard;
  the Ask refusal.
- **Phone (390 px):** the approver's dashboard and a review wizard, with no sideways scroll.
