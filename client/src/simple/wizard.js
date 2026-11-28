// A step-by-step screen (Simple mode). On a wide screen: a panel on the left
// with the title and every step (number, name, one line on what it is for),
// and on the right "Step 2 of 4", the step's name, its content and Back / Next.
// On a phone the same pieces stack, with the steps as a compact row. Written
// with createElement so the client tests can render it in Node. Every button is
// at least 44px tall (styles.css .wizard). The step is kept in the address by
// the caller.

import React from 'react';

const h = React.createElement;

/**
 * steps: [{ key, title, hint? }]; step: 1-based; children: the current step's content.
 * next: { label, onClick, disabled, hidden } (default "Next"); back: { label, onClick, hidden }.
 * onExit: the "Back to my tasks" button above the step.
 */
export function Wizard({ title, steps, step, children, next = {}, back = {}, onExit = null, busy = false }) {
  const current = steps[step - 1] || steps[0];
  const first = step <= 1;
  return h(
    'section',
    { className: 'wizard', 'aria-label': title },
    onExit ? h('button', { type: 'button', className: 'link wizard-exit', onClick: onExit }, '← Back to my tasks') : null,
    h(
      'aside',
      { className: 'wizard-rail' },
      h('h1', { className: 'wizard-title' }, title),
      h(
        'ol',
        { className: 'wizard-progress', 'aria-label': `Step ${step} of ${steps.length}` },
        steps.map((s, i) =>
          h(
            'li',
            {
              key: s.key,
              className: i + 1 === step ? 'wizard-step wizard-current' : i + 1 < step ? 'wizard-step wizard-done' : 'wizard-step',
              'aria-current': i + 1 === step ? 'step' : undefined,
            },
            h('span', { className: 'wizard-step-n' }, i + 1),
            h(
              'span',
              { className: 'wizard-step-text' },
              h('span', { className: 'wizard-step-title' }, s.title),
              s.hint ? h('span', { className: 'wizard-step-hint' }, s.hint) : null,
            ),
          ),
        ),
      ),
    ),
    h(
      'div',
      { className: 'wizard-main' },
      h(
        'header',
        { className: 'wizard-head' },
        h('p', { className: 'wizard-where' }, `Step ${step} of ${steps.length}`),
        h('h2', { className: 'wizard-step-heading' }, current.title),
        current.hint ? h('p', { className: 'wizard-step-sub' }, current.hint) : null,
      ),
      h('div', { className: 'wizard-body' }, children),
      h(
        'div',
        { className: 'wizard-nav' },
        !first && !back.hidden ? h('button', { type: 'button', className: 'btn btn-outline wizard-btn', disabled: busy, onClick: back.onClick }, back.label || 'Back') : null,
        next.hidden ? null : h('button', { type: 'button', className: 'btn btn-primary wizard-btn', disabled: busy || next.disabled, onClick: next.onClick }, next.label || 'Next'),
      ),
    ),
  );
}
