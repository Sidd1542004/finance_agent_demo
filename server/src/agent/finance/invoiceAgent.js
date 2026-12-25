// Finance Operations agent: invoice processing.
//
// This is the six-stage loop filled in for one workflow. It talks to the
// outside world only through what it is given:
//   ledger  - the accounting system (suppliers, purchase orders, goods
//             received, other invoices). Sample data today, Xero/MYOB later.
//   extract - the invoice reader (Groq, or the basic pattern reader).
//   fallback - optional: the reader used when `extract` fails or returns nothing
//             (the rules reader, when the AI reader is configured). An invoice read
//             this way gets the ai_reader_unavailable check: Needs Review, and
//             approval blocked until it is read again by the AI reader or a person
//             corrects its fields.
//   abr     - optional Australian Business Register lookup (null when not configured).
//   policy  - thresholds and tolerances.
//   save    - persists the invoice record.
//
// The agent prepares invoices for a person. It never approves an invoice and
// never creates a payment. A clean invoice scoring at or above the threshold
// goes to "Under Review": eligible for approval, still waiting for a person.

import { requestEscalation } from '../core/loop.js';
import { stampIso } from '../../clock.js';
import { validateInvoice, identifyVendor, fmtMoney } from './validation.js';
import { matchToPo, suggestPurchaseOrders, resolvePurchaseOrder } from './matching.js';
import { fingerprints, duplicateCheck } from './duplicates.js';
import { statusFromChecks, blockingUnverified, STATUS_LABEL } from './lifecycle.js';
import { dueInfo } from './due.js';
import { applyCorrections, isEmptyReading, documentKind } from './extract.js';

const SOURCE = { sample: 'from the sample set', upload: 'as an uploaded file', paste: 'as pasted text', email: 'as an email attachment' };

export function pushEvent(invoice, event) {
  if (!Array.isArray(invoice.events)) invoice.events = [];
  invoice.events.push({ at: stampIso(), ...event });
}

/** The fallback check, from the invoice's aiFallback record and the corrections made since. */
export function fallbackCheck(invoice) {
  const fb = invoice.aiFallback;
  if (!fb) return null;
  const since = (invoice.corrections || []).filter((c) => c?.at && c.at >= fb.since);
  const base = `The AI reader was unavailable (${fb.reason}), so the invoice was read by the basic rules reader, which only understands simple layouts.`;
  if (since.length) {
    const who = [...new Set(since.map((c) => c.by).filter(Boolean))].join(', ') || 'a person';
    return {
      id: 'ai_reader_unavailable',
      label: 'Read by the AI reader',
      status: 'pass',
      severity: 'review',
      detail: `${base} ${who} corrected its fields since then, and every check was run again on them.`,
    };
  }
  return {
    id: 'ai_reader_unavailable',
    label: 'Read by the AI reader',
    status: 'fail',
    severity: 'review',
    detail: `${base} Approval is blocked until it is processed again with the AI reader, or a person checks it against the original and corrects its fields with Edit fields.`,
  };
}

// `policy`: the default; a run may bring its own fixed copy (state.input.policy, see services/invoices.js).
export function createInvoiceAgent({ ledger, extract, fallback = null, abr = null, policy: defaultPolicy, save, today }) {
  /**
   * Read invoice text with the configured reader, the rules reader standing in when the
   * AI reader fails or returns nothing. Returns { reading, fellBack }. Used by the
   * understand stage, and by mailbox imports to decide whether a file is an invoice
   * before any invoice is created (services/ingestion.js).
   */
  async function read(text) {
    const hints = ledger.supplierHintsFor ? await ledger.supplierHintsFor(text) : [];
    try {
      const reading = await extract(text, { hints });
      if (fallback && isEmptyReading(reading)) throw Object.assign(new Error('The AI reader returned no invoice fields.'), { code: 'bad_output' });
      return { reading, fellBack: null };
    } catch (err) {
      if (!fallback) throw err;
      // Never a dead end, never an approval: the rules reader reads it, and a person checks it.
      const fellBack = { code: err?.code || 'error', reason: String(err?.message || err).slice(0, 300), at: stampIso() };
      return { reading: await fallback(text, fellBack), fellBack };
    }
  }

  return {
    name: 'finance.invoice-processing',
    read,

    stages: {
      // 1. Receive: take the invoice in and make sure there is something to read.
      async receive(state) {
        const { invoice } = state.input;
        const text = (invoice.rawText || '').trim();
        state.fromStatus = invoice.status || 'received';
        Object.assign(invoice, {
          status: 'processing',
          extracted: null,
          extraction: null,
          validation: null,
          match: null,
          checks: [],
          lineMatches: [],
          decision: null,
          dupKey: null,
          fingerprints: null,
          due: null,
        });
        await save(invoice);
        if (text.length < 40) {
          throw new Error('There is no readable text in this invoice. Scanned or photographed invoices need OCR, which this prototype does not include.');
        }
        const file = invoice.source?.filename ? ` (${invoice.source.filename})` : '';
        return { summary: `Invoice received ${SOURCE[invoice.source?.kind] || ''}${file}: ${text.length.toLocaleString('en-AU')} characters of text.` };
      },

      // 2. Understand: read the fields. Reviewers' hints for this supplier help
      // the reader find them; reviewers' corrections are laid over the result.
      async understand(state) {
        const { invoice } = state.input;
        // A scan or photo arrives already read by the vision reader, and a mailbox import
        // arrives already read (with how it was read: state.input.fellBack). Processing it
        // again reads its text (or transcription) with the text reader.
        let reading = state.input.reading;
        let fellBack = reading ? state.input.fellBack || null : null;
        if (!reading) ({ reading, fellBack } = await read(invoice.rawText));
        // Kept across runs (since when), so a person's later corrections can clear the check.
        invoice.aiFallback = fellBack ? { ...fellBack, since: invoice.aiFallback?.since || fellBack.at } : null;
        const { extracted, extraction } = applyCorrections(reading, invoice.corrections, invoice.rawText);
        invoice.extracted = extracted;
        invoice.extraction = extraction;
        invoice.fingerprints = fingerprints(extracted, invoice.rawText);
        invoice.dupKey = invoice.fingerprints.numberKey;
        invoice.due = dueInfo(extracted, today?.());
        await save(invoice);
        const reader = fellBack
          ? `basic rules reader, because the AI reader was unavailable (${fellBack.reason})`
          : extraction.method === 'groq-vision'
            ? `AI vision reader (${extraction.model}), from an image`
            : extraction.method === 'groq'
              ? `AI reader (${extraction.model})`
              : 'basic pattern reader';
        const helped = extraction.hints?.count
          ? ` Given ${extraction.hints.count} reviewer hint${extraction.hints.count === 1 ? '' : 's'} for ${extraction.hints.supplier || 'this supplier'}; every value was still checked against the invoice text.`
          : '';
        const corrected = extraction.corrected?.length ? ` ${extraction.corrected.length} field${extraction.corrected.length === 1 ? '' : 's'} corrected by a reviewer.` : '';
        return {
          summary: `Read invoice ${extracted.invoiceNumber || '(no number)'} from ${extracted.vendorName || 'an unknown supplier'}: ${(extracted.lines || []).length} line item(s), total ${fmtMoney(extracted.total, extracted.currency || 'AUD')}. Read by the ${reader}.${helped}${corrected}`,
          detail: { confidence: extraction.confidence, notes: extraction.notes },
        };
      },

      // 3. Decide: validate, find the supplier and PO, score the match, look for duplicates.
      async decide(state) {
        const { invoice } = state.input;
        const policy = state.input.policy || defaultPolicy;
        const e = invoice.extracted;

        // Supplier, and an optional register lookup for a well-formed ABN.
        const { vendor, by, conflict } = identifyVendor(e, await ledger.listVendors());
        let abrResult = null;
        if (abr && e.abn) abrResult = await abr(e.abn);

        const validation = validateInvoice({
          extracted: e,
          extraction: invoice.extraction,
          text: invoice.rawText,
          vendor,
          vendorBy: by,
          vendorConflict: conflict,
          abr: abrResult,
          policy,
        });

        // Duplicates first: a suspected earlier copy must not also count as
        // having used up the purchase order.
        const candidates = await ledger.findDuplicateCandidates({ fingerprints: invoice.fingerprints, excludeId: invoice.id, before: invoice.createdAt });
        const dup = duplicateCheck(candidates, invoice.duplicateCleared, (n) => fmtMoney(n, e.currency || 'AUD'));

        const skip = invoice.duplicateCleared ? [] : dup.candidates.filter((c) => !['rejected', 'cancelled', 'failed'].includes(c.status)).map((c) => c.id);

        // Purchase order: one a person linked wins, exactly as chosen; otherwise
        // the one the invoice quotes, resolved by its number ("0011" is PO-0011
        // only if no other PO has that number). The printed reference is kept as is.
        const purchaseOrders = await ledger.listPurchaseOrders();
        const resolution = invoice.poOverride
          ? { po: await ledger.findPurchaseOrder(invoice.poOverride.poNumber), how: 'linked', candidates: [] }
          : resolvePurchaseOrder(e.poNumber, purchaseOrders);
        const po = resolution.po;
        const received = po ? await ledger.receivedQuantities(po.poNumber) : null;
        const invoicedBefore = po ? await ledger.invoicedQuantities({ poNumber: po.poNumber, excludeId: invoice.id, before: invoice.createdAt, skip }) : {};
        const taxCheck = validation.checks.find((c) => c.id === 'tax_charged');
        const arithmeticStatus = validation.checks.find((c) => c.id === 'arithmetic')?.status;
        const arithmeticOk = arithmeticStatus === 'pass';
        const match = matchToPo({ extracted: e, vendor, po, received, invoicedBefore, taxStatus: taxCheck?.status || 'unverified', arithmeticOk, arithmeticStatus, policy });
        const poCheck = match.checks.find((c) => c.id === 'po_found');
        if (resolution.how === 'normalised') {
          poCheck.detail += ` The invoice prints "${e.poNumber}", which is ${po.poNumber} written differently.`;
        }
        if (resolution.how === 'ambiguous') {
          poCheck.detail = `The invoice quotes "${e.poNumber}", which could be any of ${resolution.candidates.map((p) => `${p.poNumber} (${p.vendorName})`).join(', ')}. None was chosen: a person must link the right purchase order.`;
        }
        if (!po) {
          match.suggestions = suggestPurchaseOrders({ extracted: e, vendor, vendorBy: by, purchaseOrders, policy });
          const unowned = match.suggestions.some((s) => s.supplierOwnership !== 'confirmed_by_abn');
          poCheck.detail += match.suggestions.length
            ? ` ${match.suggestions.length} possible purchase order${match.suggestions.length === 1 ? '' : 's'} found: ${match.suggestions.map((s) => `${s.poNumber} (${s.vendorName}, ${s.score}%)`).join(', ')}. These are suggestions, not confirmed matches. A reviewer must confirm one; none is linked automatically.${unowned ? " The invoice's supplier is not confirmed by ABN, so check each PO belongs to this supplier before linking it." : ''}`
            : ' No likely purchase order was found.';
        } else match.suggestions = [];
        if (invoice.poOverride) match.linkedBy = invoice.poOverride;

        const checks = [...validation.checks, dup, ...match.checks];
        // Whoever sent it, an invoice with neither a known supplier nor a purchase order
        // waits for a reviewer: never rejected, and easy to find (the Unmatched filter).
        if (!vendor && !po) {
          checks.push({
            id: 'unmatched',
            label: 'Matched to a supplier or purchase order',
            status: 'fail',
            severity: 'review',
            detail:
              'Unmatched: no supplier or purchase order found. Neither the supplier nor a purchase order on file matches this invoice. A reviewer decides what it is: link a purchase order, correct the supplier, or reject it.',
          });
        }
        // Uploads and pasted text are not turned away (a person chose them), but say so
        // when the reader thinks the document is not an invoice. Mailbox imports never
        // get here as "other": they are stopped before an invoice is created.
        const kind = documentKind({ extracted: e, extraction: invoice.extraction }, invoice.rawText);
        if (kind.type === 'other') {
          checks.unshift({
            id: 'not_an_invoice',
            label: 'Looks like an invoice',
            status: 'fail',
            severity: 'review',
            detail: `The reader thinks this may not be an invoice or a credit note: ${kind.reason}`,
          });
        }
        // Read from a scan or photo: the same model wrote the text and read the
        // fields from it, so a person always confirms them. Never straight to Under Review.
        const fb = fallbackCheck(invoice);
        if (fb) checks.unshift(fb);
        const scan = invoice.source?.scan;
        if (scan) {
          checks.unshift({
            id: 'read_from_image',
            label: 'Read from an image: confirm the key fields',
            status: 'fail',
            severity: 'review',
            detail: `This invoice was read from ${scan.from === 'pdf' ? `a scanned PDF (${scan.pages} page${scan.pages === 1 ? '' : 's'})` : 'an image'} by the AI vision reader${scan.model ? ` (${scan.model})` : ''}. Its text was transcribed by the same model that read the fields, so the check that values appear in the text is weaker than for a PDF with a text layer. Compare the supplier, ABN, invoice number, dates and amounts with the original file, and correct any that are wrong with Edit fields.`,
          });
        }
        invoice.validation = { jurisdiction: validation.jurisdiction, identifier: validation.identifier, registration: validation.registration };
        invoice.match = {
          score: match.score,
          comparison: match.comparison,
          po: match.po,
          // How the printed reference was matched to a PO, for the audit trail.
          poResolution: { reference: e.poNumber ?? null, how: resolution.how, poNumber: po?.poNumber ?? null, candidates: resolution.candidates.map((p) => p.poNumber) },
          suggestions: match.suggestions,
          linkedBy: match.linkedBy || null,
          duplicates: dup.candidates,
        };
        invoice.checks = checks.map(({ candidates: _c, ...c }) => c);
        invoice.lineMatches = match.lineMatches;
        invoice.matchedPo = po ? po.poNumber : null;
        invoice.supplier = vendor ? { name: vendor.name, abn: vendor.abn, by } : conflict ? { name: null, by: null, conflict: { name: conflict.name, abn: conflict.abn } } : null;
        await save(invoice);

        state.target = statusFromChecks(invoice.checks);
        // Failed checks, and checks that could not be confirmed and block (a missing delivery slip): each is a reason for the person.
        const failed = [...invoice.checks.filter((c) => c.status === 'fail'), ...blockingUnverified(invoice.checks)];
        for (const c of failed) requestEscalation(state, c.detail);
        const passed = invoice.checks.filter((c) => c.status === 'pass').length;
        return {
          summary: `Match score ${match.score.total}% (threshold ${match.score.threshold}%). ${failed.length ? `${failed.length} of ${invoice.checks.length} checks need a person` : `All ${passed} checks passed`}. Result: ${STATUS_LABEL[state.target]}.`,
        };
      },

      // 4. Act: prepare the invoice for a person. The agent never approves and never pays.
      async act(state) {
        return {
          summary:
            state.target === 'under_review'
              ? 'Prepared the invoice for approval review. It is eligible for approval, but not approved: a person must approve it. No payment was created.'
              : `Prepared the exceptions for a person (${STATUS_LABEL[state.target]}). No payment was created.`,
        };
      },

      // 5. Verify: confirm the agent left no payment behind.
      async verify(state) {
        const { invoice } = state.input;
        const payments = await ledger.findPayments(invoice.id);
        const live = payments.filter((p) => ['queued', 'paid'].includes(p.status));
        if (live.length) {
          await ledger.holdPayments(invoice.id);
          requestEscalation(state, 'A payment existed for an invoice that has not been approved. It has been put on hold.');
          state.target = 'needs_review';
          return { summary: 'Found a payment for an unapproved invoice and put it on hold.' };
        }
        return { summary: 'Confirmed no payment exists for this invoice.' };
      },

      // 6. Escalate: set the status and hand the invoice to a person.
      async escalate(state) {
        const { invoice } = state.input;
        const from = state.fromStatus;

        if (state.error) {
          try {
            await ledger.holdPayments(invoice.id);
          } catch {
            /* best effort: the invoice is still flagged below */
          }
          invoice.status = 'failed';
          invoice.decision = { outcome: 'failed', reasons: [`The agent stopped at the "${state.error.stage}" step: ${state.error.message}`] };
          const event = { actor: 'Agent', action: 'processed', from, to: 'failed', reason: state.error.message };
          pushEvent(invoice, event);
          await save(invoice);
          await ledger.recordAudit?.({ subjectKind: 'invoice', subjectId: invoice.id, ...event });
          state.outcome = 'failed';
          return { summary: 'Flagged for a person because the agent could not finish.' };
        }

        const to = state.target;
        const reasons = state.escalation?.reasons || [];
        invoice.status = to;
        invoice.decision = { outcome: to, reasons };
        const event = {
          actor: 'Agent',
          action: 'processed',
          from,
          to,
          reason: reasons.length ? `${reasons.length} exception(s)` : `Match score ${invoice.match?.score?.total}%`,
        };
        pushEvent(invoice, event);
        await save(invoice);
        await ledger.recordAudit?.({ subjectKind: 'invoice', subjectId: invoice.id, ...event });
        state.outcome = to;
        if (to === 'under_review') {
          return { summary: 'Sent to the approval queue as eligible for approval. A person must approve it.' };
        }
        return { summary: `Sent to a person as ${STATUS_LABEL[to]} with ${reasons.length} reason${reasons.length === 1 ? '' : 's'}.`, detail: { reasons } };
      },
    },
  };
}
