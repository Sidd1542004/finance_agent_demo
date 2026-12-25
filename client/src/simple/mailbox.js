// "Check the mailbox now" in Simple mode's Add an invoice (AddWizard.jsx). It runs
// the existing "Sync inbox now" (POST /api/ingestion/:provider/sync: reviewers and
// administrators, with the same checks and limits on the server) for each connected
// mailbox, then says what became of each email attachment, in plain words.

import { hasRole } from '../format.js';
import { resultSentence } from './addInvoice.js';

/** Reviewers (and administrators) may sync a mailbox; the server checks it again. Connecting one stays with administrators. */
export const canCheckMailbox = (user) => hasRole(user, 'reviewer');

/** "Import as invoice anyway" on a Not an invoice entry: reviewers and administrators (the server checks it again). */
export const canImportAnyway = canCheckMailbox;

/** The mailboxes a sync can run on (GET /api/ingestion/mailboxes): connected, paused or needing attention; not unset or disconnected. */
export const mailboxesToCheck = (status) => (status?.providers || []).filter((p) => ['connected', 'disabled', 'error'].includes(p.state));

/**
 * The syncs' answers as one outcome. `results`: [{ label, data }] for a sync that
 * answered (data.items: what became of each attachment), or [{ label, error }].
 */
export function mailboxOutcome(results = []) {
  const items = results.flatMap((r) => r.data?.items || []);
  return {
    imported: items.filter((i) => i.status === 'imported' && i.invoiceId),
    duplicates: items.filter((i) => i.status === 'duplicate'),
    rejected: items.filter((i) => i.status === 'rejected'),
    notInvoices: items.filter((i) => i.status === 'not_invoice'),
    failed: items.filter((i) => i.status === 'failed'),
    errors: results.filter((r) => r.error || r.data?.error).map((r) => ({ mailbox: r.label, message: r.error || r.data.error })),
  };
}

/**
 * The outcome after "Import as invoice anyway" on one entry: it leaves Not an invoice and
 * is listed with what became of it (`item`: the entry as the server returned it).
 */
export function withImportedAnyway(outcome, item) {
  const entry = { id: item.id, filename: item.filename, status: item.status, invoiceId: item.invoice?.id || null, reason: item.reason || null };
  const notInvoices = (outcome.notInvoices || []).filter((i) => i.id !== item.id);
  const add = (list) => [...list.filter((i) => i.id !== item.id), entry];
  return {
    ...outcome,
    notInvoices: item.status === 'not_invoice' ? add(notInvoices) : notInvoices,
    imported: item.status === 'imported' && entry.invoiceId ? add(outcome.imported) : outcome.imported,
    duplicates: item.status === 'duplicate' ? add(outcome.duplicates) : outcome.duplicates,
    rejected: item.status === 'rejected' ? add(outcome.rejected) : outcome.rejected,
    failed: item.status === 'failed' ? add(outcome.failed) : outcome.failed,
  };
}

/**
 * One line per attachment, and per mailbox that could not be checked:
 * [{ kind: 'imported' | 'duplicate' | 'rejected' | 'not_invoice' | 'failed' | 'error' | 'none', text, invoiceId? }].
 * `invoices`: the imported invoices by id, for their one-sentence result.
 */
export function outcomeLines(outcome, invoices = {}) {
  const lines = [
    ...outcome.imported.map((i) => ({
      kind: 'imported',
      invoiceId: i.invoiceId,
      text: invoices[i.invoiceId] ? `${i.filename}: ${resultSentence(invoices[i.invoiceId])}` : `${i.filename}: imported.`,
    })),
    ...outcome.duplicates.map((i) => ({ kind: 'duplicate', text: `${i.filename}: already here (the same file as an invoice we have). No new invoice was made.` })),
    ...outcome.rejected.map((i) => ({ kind: 'rejected', text: `${i.filename}: not imported. ${i.reason || ''}`.trim() })),
    ...(outcome.notInvoices || []).map((i) => ({
      itemId: i.id,
      kind: 'not_invoice',
      text: `${i.filename}: not an invoice. ${i.reason || ''} No invoice was made.`.replace(/\s+/g, ' ').trim(),
    })),
    ...outcome.failed.map((i) => ({ kind: 'failed', text: `${i.filename}: could not be imported this time. ${i.reason || ''}`.trim() })),
    ...outcome.errors.map((e) => ({ kind: 'error', text: `${e.mailbox}: the mailbox could not be checked. ${e.message}` })),
  ];
  return lines.length ? lines : [{ kind: 'none', text: 'No new invoices.' }];
}
