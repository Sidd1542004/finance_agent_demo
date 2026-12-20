# Full view → Simple view checklist (Stage 3, item 13)

Every action a reviewer, approver and payer can take in Full view today, and where it lives
in Simple view. Admin-only screens (Admin, Settings, mailbox connections, the demo buttons) are
left out: administrators keep Full view.

**Result: Simple view does not yet cover everything, so Full view is not hidden.** The gaps are
marked **Missing** below and listed at the end.

How this was built: from the Full-view screens (`client/src/views/*.jsx`), the invoice actions
and their roles (`server/src/agent/finance/lifecycle.js`) and the routes' role checks. The
Simple review wizard opens only invoices in the person's queue (`/api/my-tasks`), so an action
on an invoice outside the queue (approved, paid, rejected, cancelled) has no Simple home.

## Reviewer

| Full view action | Simple view |
|---|---|
| Add an invoice: sample, upload a file | Add an invoice → sample / file |
| Add an invoice: paste the invoice text | **Missing** |
| Sync the mailbox (Sync inbox now) | Add an invoice → Check the mailbox now |
| Put on hold (`hold`) | Review wizard → Decide |
| Ask for a corrected invoice (`request_correction`) | Review wizard → Decide |
| Process again (`rerun`), incl. Received | Review wizard → Decide / More actions ("Let the agent read it") |
| Edit fields (`edit_fields`) | Review wizard → More actions |
| Link a purchase order (`link_po`) | Review wizard → More actions |
| Ask the supplier: draft, edit, send, resolve, discard a query | Review wizard → step 1 (the same Disputes panel) |
| Open the invoice, PO and delivery slip documents | Review wizard → step 1 |
| See an invoice's history | Review wizard → History |
| Browse or search all invoices (any status) | **Missing**: Simple lists only the person's queue |
| Supplier emails: paste, samples, send reply, close, pass to a person (`resolveQuery`) | Invoices → Supplier emails → email wizard |
| Supplier emails: Process again (`/queries/:id/rerun`) | **Missing** |
| Payment notices: draft (processing / failed) | **Missing** |
| Payment notices: discard | Payments → Scheduled payments (payer view; reviewers have no Payments nav item) **Missing for reviewers** |
| Suppliers: look at a supplier and its history (read only) | **Missing**: no Suppliers nav item for reviewers |
| Month-end report: write, choose a month, past reports, CSV | **Missing**: Reports is approver/admin only in Simple |
| Ask (questions in plain words, `/orchestrator/ask`) | **Missing** |

## Approver

| Full view action | Simple view |
|---|---|
| Approve (`approve`), Approve what arrived (`approve_received`) | Review wizard → Decide |
| Reject (`reject`), incl. failed invoices | Review wizard → Decide |
| Not a duplicate (`clear_duplicate`) | Review wizard → Decide |
| Cancel the invoice (`cancel`) while waiting for a decision or failed | Review wizard → More actions |
| Cancel the invoice when approved or payment failed | **Missing** (invoice not in the queue) |
| Reverse approval (`reverse_approval`) | **Missing** |
| Reopen for review (`reopen`) | **Missing** |
| Start recovery / Close recovery (`start_recovery`, `close_recovery`) | **Missing** |
| Bank-detail change: reveal (with a reason), approve, reject | Suppliers → bank-detail wizard |
| Payment notices: send, discard | Payments → Scheduled payments (**Missing for approvers**: no Payments nav item) |
| Bank reconciliation: look at the lines | Reconciliation (look only; payers act) |
| Month-end report: write this month | Reports → Generate report |
| Month-end report: choose another month, past reports, CSV download | **Missing** |
| Daily summary (read only) | Reports |
| Everything a reviewer can do that the server allows approvers | See the reviewer gaps above |
| Ask | **Missing** |

## Payer

| Full view action | Simple view |
|---|---|
| Schedule payments (`schedule_payment`), incl. after a failed payment | Payments → payment run |
| Reschedule, Cancel the payment, Record a manual payment | Payments → Scheduled payments |
| Mark payment failed (`payment_failed`) | **Missing** |
| Propose new bank details for a supplier with an approved invoice | Payment run → step 2 → Propose bank details |
| Propose new bank details for any supplier (Suppliers screen) | **Missing**: no Suppliers nav item for payers |
| Withdraw my bank-detail proposal | Bank-detail wizard (reached from Suppliers: **Missing for payers**) |
| Payment notices: draft (processing / failed), discard | Discard: Scheduled payments. Draft: **Missing** |
| Payments history and a payment's detail (bank status, reference) | **Missing**: Scheduled payments lists only those still to go |
| Bank reconciliation: sample statement, confirm, not this one, leave for later | Reconciliation wizard |
| Bank reconciliation: upload or paste a real statement | **Missing** |
| Bank reconciliation: process a statement again (`/statements/:id/rerun`) | **Missing** |
| Month-end report (the server lets payers write one) | **Missing** |
| Ask | **Missing** |

## Gaps to close before Full view can be hidden from non-admins

1. **Invoices outside the queue**: browse/search all invoices, and act on approved, paid,
   rejected or cancelled ones (cancel when approved, reverse approval, reopen, start and close
   recovery, mark payment failed). One way: a Simple invoice list with a search, opening a
   read-only summary with the actions the server offers for that invoice.
2. **Bank statements**: upload or paste a real statement; process one again.
3. **Payments**: a history of past payments with their detail; draft a payment notice.
4. **Payment notices for reviewers and approvers**: they have no Payments nav item.
5. **Suppliers for payers and reviewers**: propose details for any supplier (payer), withdraw a
   proposal, look at a supplier (reviewer).
6. **Supplier emails**: Process again.
7. **Add an invoice**: paste the invoice text.
8. **Reports**: another month, past reports, CSV; and writing a report for reviewers and
   payers (the server allows it).
9. **Ask**: the plain-words question screen.

Some of these may be fine to leave in Full view only (for example Ask, CSV download, or the
month-end report for reviewers and payers). That is your call: say which gaps must be closed
and which can stay admin-only, and the restriction is built after that.
