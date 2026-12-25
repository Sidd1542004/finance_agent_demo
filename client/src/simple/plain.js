// Simple mode's one map from server codes to plain sentences. The server's
// codes (statuses, check ids, action ids) are unchanged; only what a person
// reads here is different. Anything not listed falls back to the code in words.

const words = (code) => String(code ?? '').replace(/_/g, ' ');

/** An invoice status as a short sentence about where it stands. */
export const STATUS_SENTENCE = Object.freeze({
  received: 'Just arrived; the agent is about to check it.',
  processing: 'The agent is checking it now.',
  under_review: 'Everything checks out. It is waiting for an approver.',
  needs_review: 'The agent found something a person needs to look at.',
  on_hold: 'On hold until someone sorts out the problem.',
  approved: 'Approved. A payer can schedule the payment.',
  payment_pending: 'Approved and the payment is scheduled.',
  payment_processing: 'The bank is making the payment now.',
  payment_completed: 'Paid.',
  payment_failed: 'The payment did not go through.',
  rejected: 'Rejected. It will not be paid.',
  cancelled: 'Cancelled.',
  failed: 'The agent could not read it. A person needs to look at it.',
});

/** A check, as a sentence about what it found (problem) or what was fine (passed). */
export const CHECK_SENTENCE = Object.freeze({
  quantity_match: {
    problem: 'It bills for more than was ordered or delivered.',
    unverified: 'No delivery slip is recorded yet, so delivery is not confirmed.',
    pass: 'The quantities match what was ordered and delivered.',
  },
  price_match: { problem: 'A price is higher than the purchase order.', pass: 'The prices match the purchase order.' },
  tax_charged: { problem: 'The GST is not 10% of the subtotal.', pass: 'The GST is right.' },
  arithmetic: { problem: "The invoice's amounts don't add up.", unverified: 'The amounts could not be fully checked.', pass: 'The amounts add up.' },
  duplicate: { problem: 'It may be a duplicate of an invoice we already have.', pass: 'It is not a duplicate.' },
  po_found: { problem: 'No matching purchase order was found.', pass: 'It matches a purchase order.' },
  supplier_known: { problem: 'The supplier is not one of ours.', pass: 'The supplier is one of ours.' },
  supplier_tax_id: {
    problem: "The supplier's ABN is not valid.",
    unverified: "The supplier's ABN looks valid but was not checked with the register.",
    pass: "The supplier's ABN is valid.",
  },
  match_score: { problem: 'The overall match is below the approval threshold.', pass: 'The overall match is above the approval threshold.' },
  reader_confidence: { problem: 'The agent was not fully sure it read the invoice correctly.', pass: 'The agent read the invoice confidently.' },
  required_fields: { problem: 'Some details are missing from the invoice.', pass: 'All the details are there.' },
  gst_registration: {
    problem: 'The supplier is not registered for GST.',
    unverified: "The supplier's GST registration was not checked.",
    pass: 'The supplier is registered for GST.',
  },
  ai_reader_unavailable: { problem: 'The AI reader was unavailable, so a person should check the details.', pass: 'Read by the AI reader.' },
  read_from_image: { problem: 'It was read from a photo or scan: check the key details.', pass: 'Read from a document with text.' },
  unmatched: { problem: 'Unmatched: no supplier or purchase order found.', pass: 'It matches a supplier or a purchase order.' },
  not_an_invoice: { problem: 'The reader thinks this may not be an invoice.', pass: 'It looks like an invoice.' },
});

/** Is a check a problem a person must see (failed, or could not be confirmed and blocks)? */
export const isProblem = (c) => c?.status === 'fail' || (c?.status === 'unverified' && c?.blocking === true);

/** One check in plain words. */
export function checkSentence(c) {
  const s = CHECK_SENTENCE[c?.id];
  if (!s) return `${words(c?.label || c?.id)}: ${c?.status === 'pass' ? 'fine' : c?.status === 'fail' ? 'a problem' : 'not confirmed'}.`;
  if (c.status === 'pass') return s.pass;
  if (c.status === 'unverified') return s.unverified || s.problem;
  return s.problem;
}

/** The actions Simple mode offers, in plain words, with one line on what each does. */
export const ACTION_PLAIN = Object.freeze({
  approve: { label: 'Approve', help: 'Approve it for payment. A payer schedules the payment next.' },
  approve_received: { label: 'Approve what arrived', help: 'Approve only the quantity that was delivered. The rest is not paid.' },
  reject: { label: 'Reject', help: 'It will not be paid. Say why in the note.' },
  hold: { label: 'Put on hold', help: 'Park it until the problem is sorted out. Say why in the note.' },
  request_correction: { label: 'Ask for a corrected invoice', help: 'Record that a corrected invoice was asked for. It stays on hold.' },
  rerun: { label: 'Check it again', help: 'The agent checks it again against the latest records.' },
  clear_duplicate: { label: 'Not a duplicate', help: 'Confirm it is not a duplicate. The agent checks it again.' },
});

/** "Process again" on an invoice the agent never read (Received, its import cut off). */
export const RERUN_UNREAD = Object.freeze({
  label: 'Let the agent read it',
  help: 'The agent never started on this invoice (its import was cut off). It reads and checks it now; nothing is approved or paid.',
});

/** A note to start from for each action (the person can change it). */
export const NOTE_SUGGESTION = Object.freeze({
  approve: 'Checked against the purchase order and the delivery.',
  approve_received: 'Approving the quantity received; the rest when it arrives.',
  reject: 'Rejected: ',
  hold: 'On hold: waiting for ',
  request_correction: 'Asked the supplier for a corrected invoice.',
  rerun: '',
  clear_duplicate: 'Checked: not the same invoice.',
});

export const statusSentence = (status) => STATUS_SENTENCE[status] || `Status: ${words(status)}.`;
