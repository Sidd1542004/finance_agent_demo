# Simple mode demo: 12-minute run-through

Three people, three browser windows: **Rita (reviewer)**, **Priya (approver)** and **Sam (payer)**,
plus the administrator's window (**Ada**), which loads the demo month and proposes bank details.
The path below was run end to end by `scripts/demo-path.mjs` on a fresh demo month, with no console
errors, and `e2e/` rehearses it with the automations on or off (it reads which from Settings). The screenshots of every step are in [screenshots/](screenshots/README.md) (desktop and phone).

## Before the meeting (10 minutes, not shown)

1. **Environment.** One with `DEMO_MODE=true`, the simulated bank and `SUPPLIER_EMAIL_MODE=outbox`
   (nothing is emailed). Do not use Production.
2. **Accounts.** As an administrator, open **Full view → Admin** and make three users, each with one
   role: a reviewer, an approver and a payer. They must be three different people: the approver
   cannot schedule the payment for an invoice they approved.
3. **Fresh demo month.** As the administrator, open the profile menu (your name, top right) and press
   **Load demo month**. It deletes
   everything and loads the September/October demo invoices. Wait for it to finish.
4. **Three windows that don't share a sign-in.** Windows of the same browser share the session, so
   use, for example, Chrome, a Chrome incognito window and Edge (or three Chrome profiles). Sign in
   as Rita, Priya and Sam, one per window. Each lands on **Simple** mode, "What needs you today".
5. **The agent's automations.** Ada: **Full view → Settings → Agent automations** (the summary at the top says how many are on).
   All five are on by default (schedule approved payments, reject duplicates, email the supplier,
   check again when a slip or PO arrives, reject invoices with no supplier and no PO). This script
   is the flow with all five on and the AI reader on (a Groq key is set).
6. Check: Rita sees **5 invoices to decide**, Priya **5**, Sam **All clear**. The agent has already
   rejected the copy of HOS-10482 (identical document) and CPS-0388 (no known supplier, no purchase
   order), emailed Harbour Office Supplies about HOS-10517's price and put it On Hold, and
   BG-2026-0914 and BG-2026-0977 are Under Review with no problems.

**AI reader off.** The rules reader is less sure how it read each invoice, so the agent acts only on
what does not depend on the reading: it still rejects the identical copy of HOS-10482, but it
rejects and emails nothing else, and leaves those invoices for a person (Rita sees 6). To show the
full flow without a Groq key, lower **Settings → confidence floor** to 85%.

**Automations off.** The steps marked *(automations off)* are the flow without them: Rita sees 7
invoices, she sends the supplier query herself and Sam schedules every payment.

## The run-through

### 0:00 to 1:00: the idea (Rita's window)

**Say:** "Every invoice is checked by the agent before a person sees it. Each person only gets
what needs them today. Here are three of them: a reviewer, an approver and a payer."

### 1:00 to 2:30: the dashboard (Rita)

Point at, top to bottom:

- **The sidebar.** "Only what Rita's role uses: Home, Invoices (the badge is how many wait for her),
  Supplier emails and Suppliers. Sam the payer sees Payments and Bank reconciliation instead." Press
  **/** to show the search: it offers only the screens and actions her role may use.
- **The banner.** The date, the greeting, the summary sentence and, when there is any, **Also
  waiting for you** (supplier emails, queries, bank lines) with their counts. **Check the mailbox**
  and **Add an invoice** are her two buttons.
- **The four figures.** "Overdue, with the oldest due date; the decisions
  waiting for her, ready or needing a look; the problems the checks caught before anything was paid,
  and their value; and what the agent handled this month. The hours saved are an estimate at 6
  minutes per invoice, and it says so. Every figure comes from the records, not the AI."
- **Decisions waiting for you.** "Only the invoices Rita may act on, in the order to do them, with
  what the agent found: green is nothing found, amber needs a check, red may not be a genuine
  invoice. The copy of HOS-10482 and CPS-0388 aren't here: the agent rejected them itself."
- **Invoices → All invoices**, status *Rejected*, open **HOS-10482**: "Done by the agent: rejected
  as a duplicate of invoice HOS-10482 (identical document)", with **Open the original**. "An
  approver can reopen it if it is not a copy." CPS-0388 says why too: no known supplier, no purchase
  order.
- **On the right** (payers and approvers): "The payments due in the next 7 days." The problems caught
  by value are one click away: **See them by value** on the figure. Bank statement lines waiting for
  a match show as one line above the list, only when there are any.
- **One screen for everyone.** Rita, Priya and Sam have no Simple / Full switch: everything they do
  is in Simple mode. Only the administrator (Ada) has it, in her profile menu with Load demo month
  and Reset, for settings and users.
- **Ask the agent** (in the top bar, on every screen). "Ask anything about the records; it answers
  from them and never changes anything."

### 2:30 to 4:30: add an invoice (Rita)

1. Click **Add an invoice**.
2. Pick the sample **"Bills for more than was delivered"** (Southern Cross Pallets, SCP-7731).
3. **Step 2, the agent checks it.** "These are the agent's own recorded steps: read it, checked it
   against the purchase order, the delivery slip and the tax, and it made sure nothing was paid."
4. Click **See the result**. "It is the same file as the SCP-7731 already in this month's records,
   so the agent rejected it as a duplicate itself, with a link to the original. Nobody had to
   notice." *(Automations off: "it found problems and it needs a person"; click **Review now** and
   continue with the next section.)*

### 4:30 to 7:00: the quantities, and how the supplier is asked (Rita)

With the automations on, open the month's own SCP-7731 from **Invoices** (search *SCP-7731*, the
one that is not Rejected): ordered 12, delivered 10, billed 12, and its **Delivery slip** opens.
Then open **HOS-10517** (Waiting for a decision): "Done by the agent: Emailed
accounts@harbouroffice.example about the price above the order." "The agent sends the query to the
address on file, never to one taken from the invoice, once per problem, with one reminder after 5
business days; then it comes back to a person." The steps below are the review *(automations off)*.

1. **Step 1, what the agent found.** "First the situation in one sentence, then only the
   problems, in plain words. The checks that passed are folded away."
   - Click **Delivery slip** under Documents: "the slip says 10 pallets arrived".
   - Point at the **Ordered / Delivered / Billed** table: 12 ordered, 10 delivered, 12 billed.
   - Click **Show checks that passed** and close it again.
2. Click **Decide**. "Only what Rita is allowed to do on this invoice right now. She can't approve:
   that's the approver's job."
3. Choose **Ask the supplier**, then **Draft query to supplier**.
   "The amounts are worked out by the system: 2 pallets × AUD 38.50 plus GST = AUD 84.70. The
   wording can be edited. Nothing is sent until she presses Send."
4. Press **Send**. "Sent, and recorded with her name and the time. This is the demo, so it went to
   the simulated outbox, not to a real supplier."
5. Click **Back to my tasks**.

### 7:00 to 8:30: the agent's hold, Rita's hold, and a delivery slip arrives

1. **Invoices**, search **HOS-10517**, **Open**. "The price is above the purchase order. With the
   AI reader on, the agent put it On Hold itself: its history says the agent did it, and the
   problem names the price. Nobody paid it, and nobody had to notice." (With the AI reader off it
   is still in Needs Review: say the agent leaves it for a person when it is less sure how it read
   the invoice.)
2. Back on the dashboard, click **Review** on the BG-2026-0951 row. "There's no purchase order, so
   it can't be matched yet."
3. **Decide → Put on hold → Add a note.** Type "Waiting for the supplier's PO number".
4. **Confirm: Put on hold.** "Done, the next count, and Next invoice."
5. Open BG-2026-0951 from **Invoices** and click **History**: "The note and her name are in the
   invoice's history."

6. Open **HOS-10560** from **Invoices** ("no delivery slip yet"). Rita has no **Record the
   delivery slip**: by default only administrators record slips (**Settings → Who may record a
   delivery slip in the app**). In Ada's window: **Invoices → HOS-10560 → Delivery slip arrived?
   → Record the delivery slip**, attach the slip (a PDF, JPG or PNG; it can't be recorded
   without one) **→ Record it**. "Ready to approve now: HOS-10560. The agent checked it again as
   soon as the slip was in; it never approves anything itself." Priya's review of it shows
   "Delivery slip recorded by Ada Admin, <date>", and **Delivery slip** opens the file Ada
   attached.

**Say, if asked why the approver doesn't do this:** holding is a reviewer action in this
system's roles. The approver decides; the reviewer parks invoices that need more information.

### 8:30 to 10:15: approve BG-2026-0914 (Priya's window)

1. Refresh Priya's dashboard. Her main task is **Ready to approve**; anything that needs a look
   first is listed under it. "Approving is the one step that stays with a person." **Also waiting
   for you**, in the banner, shows the supplier queries (the agent's; *automations off:* the one Rita sent).
2. Click **Review** on the BG-2026-0914 row. "AUD 18,029. Ordered 10, delivered 10, billed 10 on both lines."
3. Click **Decide**. "Priya only gets Approve and Reject: the decisions an approver makes."
4. **Approve → Add a note** (a suggestion is filled in; keep or change it) **→ Confirm: Approve**.
5. "Done: approved." BG-2026-0914 is AUD 18,029, above the agent's automatic payment limit
   (**Settings → Largest payment the agent schedules on its own**, AUD 5,000 by default), so the
   agent leaves it for Sam: it is in his **Payments to schedule**, with "Not scheduled by the
   agent: Above the automatic payment limit". "Large payments always get a payer's eye." (With a
   higher limit, the agent would try and stop at Bluegum's unverified bank details instead, and
   list it under **Payments the agent couldn't schedule** for Ada.)

### 10:15 to 11:15: bank details, then the payment run (Ada's, Priya's and Sam's windows)

Bluegum has no verified bank details yet, so a bank payment would be refused. Proposing bank
details is for payers and administrators; here the administrator (Ada, the window that loaded the
demo month) proposes, Priya approves and Sam pays. Three different people touch the money.

1. Sam: refresh the dashboard: **Payments to schedule** shows 1. Click **Open payments**: the
   payment run's step 1 lists BG-2026-0914, overdue, with the simulated account. **Check the
   warnings**: "Bluegum has no verified bank details." Leave Sam's window there.
2. Ada (Simple mode): open **Suppliers → Bluegum → Propose new bank details**, enter Account name
   *Bluegum IT Services (SIMULATED)*, BSB *999-003*, account *33916001*, say where they came from,
   **Submit for approval**.
3. Priya: **Suppliers → Bluegum → Verify the details**, type why, **Show the full details**,
   **Approve or reject → Approve the new details**. "Two people for every bank change, and the
   proposer can't approve it."
4. Sam: open the payment run again. The warning is now "changed recently". **Choose what to
   schedule** (EFT, the next possible date) **→ Schedule 1 payment**. Done shows when the
   simulated bank runs it. **See scheduled payments** shows Reschedule and Cancel. "The payer
   handles what the agent couldn't schedule, cancellations and the history."
5. Ada approves **BG-2026-0977** (Review → Decide → Approve). Now the bank details are verified and
   the account has the money, so the agent schedules it by EFT for the next payment slot at once:
   its page says "Done by the agent: Payment of … scheduled by EFT", and the audit trail records
   **Agent** as the scheduler, not Ada. Sam can still cancel or reschedule it until the bank run
   sends it. *(Automations off: it is in Sam's payment run, but not Ada's: she approved it.)*
6. Ada's dashboard: **Handled by the agent today** counts what it did in this session: payments
   scheduled, duplicates rejected, suppliers emailed, invoices ready after a re-check, invoices
   rejected with no supplier or PO. (What it did while loading the demo month is dated in the demo
   month, so it isn't "today".)

If time is short, skip steps 2–3 and schedule it by Cheque: the wizard starts on Cheque for a
supplier without verified details, and shows "Bank details not verified for Bluegum IT Services:
paying by cheque" on the warnings, schedule and Done steps.

### 11:15 to 12:00: close

- Optional: Sam **Bank reconciliation** (one statement line at a time), Priya **Month-end report →
  Generate report** (the month-end report, written from this month's records), Rita
  **Invoices → Supplier emails** (a bank-detail request is never answered).
- Optional: Rita **Invoices → All invoices**, search *bluegum*, **Open**: the invoice page with its
  history, **More actions** and the preset questions for **Ask the agent**. Priya on an approved
  invoice sees Reverse the approval and Reopen; Sam on a scheduled one sees Mark the payment failed.
- Ada's window: **Full view** shows the administrators' screens (Settings, Users, the mailbox).
- **Say:** "Every decision went through the same checks as before: who is allowed, the note, the
  history. The agent's own actions are in the audit trail as done by Agent, and on each invoice."
- **What stays with people:** approving, bank-detail changes (two people), supplier emails asking to
  change bank details, statement lines the agent can't match, supplier replies, and anything a rule
  can't decide.

## If something goes wrong

- **"This invoice changed; here's the latest."** Someone else acted on the same invoice. The latest
  is already on screen: continue from step 1.
- **A card doesn't update.** Click **Back to my tasks** or refresh the page.
- **Start again.** As the administrator, open the profile menu and press **Load demo month** (deletes everything), then
  refresh the three windows. With the AI reader on, it can take up to four minutes on
  Groq's free tier: it spaces its calls to stay within the limit, so the agent's emails and
  rejections are there when it finishes. An invoice that says "Agent waiting to re-read with the AI
  (busy)" is read again by itself within a few minutes: leave it.
- **An emailed invoice is stuck in "Received".** Its import was cut off (for example by a server
  restart) before the agent started. The next mailbox check finishes it on its own. To do it now,
  wait a minute after it arrived, then as the reviewer:
  - **Simple:** it is first in **Invoices to decide**. Open it, choose **Decide**, then **Let the
    agent read it**, then **Confirm**.
  - Or **Invoices → All invoices**, status *Waiting for a decision*, open it, **More actions →
    Process again**.

## Optional: an invoice by email (Rita, about 1 minute)

With a mailbox connected (an administrator does that in Full view, Admin), the reviewer's **Add an
invoice** has a third option: **Check the mailbox now**. It is the same as **Sync inbox now**: the
agent's steps for each new invoice, then one sentence per email attachment, with **Review … now**.
If nothing new arrived, it says **No new invoices**. Send the email a minute before you show this.
