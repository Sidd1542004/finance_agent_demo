# Simple mode demo: 12-minute run-through

Three people, three browser windows: **Rita (reviewer)**, **Priya (approver)** and **Sam (payer)**,
plus the administrator's window (**Ada**), which loads the demo month and proposes bank details.
The path below was run end to end by `scripts/demo-path.mjs` on a fresh demo month, with no console
errors. The screenshots of every step are in [screenshots/](screenshots/README.md) (desktop and phone).

## Before the meeting (10 minutes, not shown)

1. **Environment.** One with `DEMO_MODE=true`, the simulated bank and `SUPPLIER_EMAIL_MODE=outbox`
   (nothing is emailed). Do not use Production.
2. **Accounts.** As an administrator, open **Full view → Admin** and make three users, each with one
   role: a reviewer, an approver and a payer. They must be three different people: the approver
   cannot schedule the payment for an invoice they approved.
3. **Fresh demo month.** As the administrator, press **Load demo month** in the top bar. It deletes
   everything and loads the September/October demo invoices. Wait for it to finish.
4. **Three windows that don't share a sign-in.** Windows of the same browser share the session, so
   use, for example, Chrome, a Chrome incognito window and Edge (or three Chrome profiles). Sign in
   as Rita, Priya and Sam, one per window. Each lands on **Simple** mode, "What needs you today".
5. Check: Rita sees **7 invoices to decide**, Priya **7**, Sam **All clear**.

If the AI reader is on (a Groq key is set), a few things look different from the screenshots: the
supplier email is drafted by the AI (the label says so) instead of the template, BG-2026-0914 and
BG-2026-0977 are Under Review with no problems, and the agent has already put HOS-10517 On Hold
itself for the price above the order. The steps are the same.

## The run-through

### 0:00 to 1:00: the idea (Rita's window)

**Say:** "Every invoice is checked by the agent before a person sees it. Each person only gets
what needs them today. Here are three of them: a reviewer, an approver and a payer."

### 1:00 to 2:30: the dashboard (Rita)

Point at, top to bottom:

- **The navigation.** "Only what Rita's role uses: the dashboard and invoices. Sam the payer sees
  Payments and Reconciliation instead."
- **The briefing line and the four figures.** "Overdue, with the oldest due date; the decisions
  waiting for her, ready or needing a look; the problems the checks caught before anything was paid,
  and their value; and what the agent handled this month. The hours saved are an estimate at 6
  minutes per invoice, and it says so. Every figure comes from the records, not the AI."
- **Decisions waiting for you.** "Only the invoices Rita may act on, in the order to do them, with
  what the agent found: green is nothing found, amber needs a check, red may not be a genuine
  invoice."
- **On the right.** "The problems caught, by value; and for payers and approvers, the bank statement
  and the payments due in the next 7 days."
- **One screen for everyone.** Rita, Priya and Sam have no Simple / Full switch: everything they do
  is in Simple mode. Only the administrator (Ada) has the switch, for settings and users.
- **Ask the agent** (in the top bar, on every screen). "Ask anything about the records; it answers
  from them and never changes anything."

### 2:30 to 4:30: add an invoice (Rita)

1. Click **Add an invoice**.
2. Pick the sample **"Bills for more than was delivered"** (Southern Cross Pallets, SCP-7731).
3. **Step 2, the agent checks it.** "These are the agent's own recorded steps: read it, checked it
   against the purchase order, the delivery slip and the tax, and it made sure nothing was paid."
4. Click **See the result**. "One sentence: it found problems and it needs a person."
5. Click **Review now**.

### 4:30 to 7:00: review SCP-7731 and ask the supplier (Rita)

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

### 7:00 to 8:30: the agent's hold, then Rita puts BG-2026-0951 on hold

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

**Say, if asked why the approver doesn't do this:** holding is a reviewer action in this
system's roles. The approver decides; the reviewer parks invoices that need more information.

### 8:30 to 10:15: approve BG-2026-0914 (Priya's window)

1. Refresh Priya's dashboard. "She sees the query Rita sent under **Also waiting for you**."
2. Click **Review** on the BG-2026-0914 row (or **Review all in order**, then **Skip** three times). "AUD 18,029. Ordered 10, delivered 10, billed 10 on both lines."
3. Click **Decide**. "Priya only gets Approve and Reject: the decisions an approver makes."
4. **Approve → Add a note** (a suggestion is filled in; keep or change it) **→ Confirm: Approve**.
5. "Done: approved, and a payer can now schedule the payment."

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
   simulated bank runs it. **See scheduled payments** shows Reschedule and Cancel.

If time is short, skip steps 2–3 and schedule it by Cheque: the wizard starts on Cheque for a
supplier without verified details, and shows "Bank details not verified for Bluegum IT Services:
paying by cheque" on the warnings, schedule and Done steps.

### 11:15 to 12:00: close

- Optional: Sam **Reconciliation** (one statement line at a time), Priya **Reports → Generate
  report** (the month-end report, written from this month's records), Rita
  **Invoices → Supplier emails** (a bank-detail request is never answered).
- Optional: Rita **Invoices → All invoices**, search *bluegum*, **Open**: the invoice page with its
  history, **More actions** and the preset questions for **Ask the agent**. Priya on an approved
  invoice sees Reverse the approval and Reopen; Sam on a scheduled one sees Mark the payment failed.
- Ada's window: **Full view** shows the administrators' screens (Settings, Users, the mailbox).
- **Say:** "Every decision went through the same checks as before: who is allowed, the note, the
  history. Only what's on the screen changed."

## If something goes wrong

- **"This invoice changed; here's the latest."** Someone else acted on the same invoice. The latest
  is already on screen: continue from step 1.
- **A card doesn't update.** Click **Back to my tasks** or refresh the page.
- **Start again.** As the administrator, press **Load demo month** (deletes everything), then
  refresh the three windows. With the AI reader on, it takes a little longer than before: when
  Groq's per-minute limit is reached it now waits and tries again, instead of leaving invoices
  flagged "AI reader unavailable".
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
