import { useState } from 'react';
import AskView from '../views/Ask.jsx';

// "Ask the agent" in Simple mode: the existing Ask panel (POST /api/orchestrator/ask,
// read-only, answers scoped to the person's roles by the server), inline with preset
// questions on an invoice page, or opened from the button on every Simple screen.

export function AskPanel({ presets = [], onError, openInvoice, compact = true }) {
  return <AskView onError={onError} openInvoice={openInvoice} presets={presets} compact={compact} title="Ask the agent" />;
}

/** The button on every Simple screen, and the panel it opens beside the page. */
// `open` / `onOpenChange`: optional, so the top bar's search can open it too.
export function AskButton({ onError, openInvoice, open: openProp, onOpenChange }) {
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const setOpen = (next) => {
    const value = typeof next === 'function' ? next(open) : next;
    if (onOpenChange) onOpenChange(value);
    else setOpenState(value);
  };
  return (
    <>
      <button type="button" className="cc-btn ask-fab" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? 'Close' : 'Ask the agent'}
      </button>
      {open && (
        <div className="ask-drawer" role="dialog" aria-label="Ask the agent">
          <AskPanel
            onError={onError}
            openInvoice={(id) => {
              setOpen(false);
              openInvoice(id);
            }}
          />
        </div>
      )}
    </>
  );
}
