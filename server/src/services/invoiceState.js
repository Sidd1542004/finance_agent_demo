// One invoice's state in plain words, for Simple mode's review wizard
// (GET /api/invoices/:id/state). The same state the Ask assistant explains
// (orchestrator/stateReason.js), built from the same read-only views of the
// same records: code works it out; nothing here is written by a model.

import { getInvoiceDetail } from './invoices.js';
import { getPayment, listAuditEntries } from './listings.js';
import { invoiceDetail, paymentDetail, history } from '../orchestrator/views.js';
import { stateReason } from '../orchestrator/stateReason.js';

/** { sentence, state }: "It is in Needs Review. <what stops it>" and the full state reason. */
export async function invoiceState(id, actor) {
  const detail = await getInvoiceDetail(id, actor);
  const view = invoiceDetail(detail, actor);
  const paymentId = detail.payment?._id || detail.payment?.id || null;
  const [payment, log] = await Promise.all([
    paymentId ? getPayment(actor, String(paymentId)).then((r) => paymentDetail(r, actor).payment) : null,
    listAuditEntries(actor, { subjectId: String(id), limit: 50 }).then((r) => history(r).items),
  ]);
  const state = stateReason(view, { payment, history: log, viewer: actor });
  const sentence = [`It is in ${state.statusLabel}.`, ...state.blockers, state.overdueCause].filter(Boolean).join(' ');
  return { sentence, state };
}
