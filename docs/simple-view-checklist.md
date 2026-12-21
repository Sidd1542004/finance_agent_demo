# Full view → Simple view checklist

Every action a reviewer, approver and payer can take in Full view, and where it lives in
Simple view. Nothing is missing, so Full view is now for administrators only (Stage 3): only
they see the Simple / Full switch, and `?view=full` or a saved Full preference brings anyone
else to the Simple dashboard.

This is a presentation choice, not a security boundary. Every endpoint keeps its own role
check; `server/test/simpleCoverage.test.js` calls the endpoints behind each row below for each
role, and checks that the admin-only ones (users, settings, the mailbox connection, run due
payments, reset) refuse everyone else.

**Admin-only, in Full view** (as decided): Settings, Users, the mailbox connection, Agent runs,
the raw audit log and the month-end report's CSV download. The server enforces the CSV rule too: `GET /api/reports/:id/csv` refuses
everyone but administrators. Month-end reports themselves are for approvers and
administrators on the server as well: `GET /api/reports`, `GET /api/reports/:id`,
`POST /api/reports` and the assistant's report tools refuse reviewers and payers.

How this was built: from the Full-view screens (`client/src/views/*.jsx`), the invoice actions
and their roles (`server/src/agent/finance/lifecycle.js`) and the routes' role checks.

## Reviewer

| Full view action                                                      | Simple view                                                                        |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Add an invoice: sample, upload a file                                 | Add an invoice → sample / file                                                     |
| Add an invoice: paste the invoice text                                | Add an invoice → Or paste the invoice text                                         |
| Sync the mailbox (Sync inbox now)                                     | Add an invoice → Check the mailbox now                                             |
| Put on hold, ask for a corrected invoice                              | Review wizard → Decide                                                             |
| Process again (`rerun`), incl. Received                               | Review wizard → Decide / More actions; invoice page → More actions                 |
| Edit fields, link a purchase order                                    | Review wizard → More actions; invoice page → More actions                          |
| Ask the supplier: draft, edit, send, resolve, discard a query         | Review wizard → step 1; invoice page (the same Disputes panel)                     |
| Open the invoice, PO and delivery slip documents                      | Review wizard → step 1; invoice page                                               |
| See an invoice's history                                              | Review wizard → History; invoice page → History                                    |
| Browse or search all invoices (any status)                            | Invoices → All invoices (search by number or supplier, filter by status) → Open    |
| Supplier emails: paste, samples, send reply, close, pass to a person  | Invoices → Supplier emails → email wizard                                          |
| Supplier emails: Process again                                        | Email wizard → step 1 → Process again                                              |
| Suppliers: look at a supplier (no bank details for reviewers)         | Suppliers (read only)                                                              |
| Month-end report                                                      | Not available: reports are for approvers and administrators (the server refuses)  |
| Payment notices (draft, discard)                                      | Not offered in Simple, as decided (reviewers get no payment notices)               |
| Ask                                                                   | "Ask the agent" on every screen; preset questions on an invoice page               |

## Approver

| Full view action                                                     | Simple view                                                           |
| -------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Approve, approve what arrived, reject, not a duplicate                | Review wizard → Decide                                                |
| Cancel the invoice while waiting for a decision or failed             | Review wizard → More actions; invoice page → More actions             |
| Cancel the invoice when approved or payment failed                    | Invoices → All invoices → invoice page → More actions                 |
| Reverse approval                                                      | Invoice page → More actions                                           |
| Reopen for review                                                     | Invoice page → More actions                                           |
| Start recovery / close recovery                                       | Invoice page → More actions                                           |
| Bank-detail change: reveal (with a reason), approve, reject           | Suppliers → bank-detail wizard                                        |
| Payment notices: send, discard                                        | Payments → Scheduled payments; Payments → Payment history → Details   |
| Payments: history and a payment's detail                              | Payments → Payment history                                            |
| Bank statements and reconciliation: look                              | Reconciliation (lines and Bank statements, look only; payers act)     |
| Month-end report: write a chosen month, past reports                  | Reports → Month → Generate report; Past reports → Open                |
| Daily summary (read only)                                             | Reports                                                               |
| Browse or search all invoices                                         | Invoices → All invoices                                               |
| Ask                                                                   | "Ask the agent" on every screen; preset questions on an invoice page  |

## Payer

| Full view action                                                    | Simple view                                                                  |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Schedule payments, incl. after a failed payment                      | Payments → Prepare the payment run                                           |
| Reschedule, cancel the payment, record a manual payment              | Payments → Scheduled payments                                                |
| Mark payment failed                                                  | Invoices → All invoices → invoice page → More actions                        |
| Propose new bank details for any supplier                            | Suppliers → Propose new bank details (also from the payment run's warnings) |
| Withdraw my bank-detail proposal                                     | Suppliers → See or withdraw my proposal                                      |
| Payment notices: draft ("in progress", "not completed"), discard     | Payments → Payment history → Details                                         |
| Payments: history and a payment's detail                             | Payments → Payment history                                                   |
| Bank reconciliation: confirm, not this one, leave for later          | Reconciliation (one line at a time)                                          |
| Bank statements: upload a file or paste the text; the sample         | Reconciliation → Bank statements                                             |
| Bank statements: process one again                                   | Reconciliation → Bank statements → Process again                             |
| Browse or search all invoices                                        | Invoices → All invoices                                                      |
| Month-end report                                                     | Not available: reports are for approvers and administrators (the server refuses) |
| Ask                                                                  | "Ask the agent" on every screen; preset questions on an invoice page         |
