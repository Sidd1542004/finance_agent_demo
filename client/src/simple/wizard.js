// A step-by-step screen (Simple mode): a title, "Step 2 of 4" with the steps
// named, the step's content, and Back / Next. Written with createElement so the
// client tests can render it in Node. Mobile first; every button is at least
// 44px tall (styles.css .wizard). The step is kept in the address by the caller.

import React from 'react';

const h = React.createElement;

/**
 * steps: [{ key, title }]; step: 1-based; children: the current step's content.
 * next: { label, onClick, disabled, hidden } (default "Next"); back: { label, onClick, hidden }.
 * onExit: the "Back to my tasks" link above the steps.
 */
export function Wizard({ title, steps, step, children, next = {}, back = {}, onExit = null, busy = false }) {
  const current = steps[step - 1] || steps[0];
  const first = step <= 1;
  return h(
    'section',
    { className: 'wizard', 'aria-label': title },
    onExit ? h('button', { type: 'button', className: 'link wizard-exit', onClick: onExit }, '← Back to my tasks') : null,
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
          h('span', { className: 'wizard-step-title' }, s.title),
        ),
      ),
    ),
    h('p', { className: 'wizard-where' }, `Step ${step} of ${steps.length}: ${current.title}`),
    h('div', { className: 'wizard-body' }, children),
    h(
      'div',
      { className: 'wizard-nav' },
      !first && !back.hidden ? h('button', { type: 'button', className: 'btn btn-outline wizard-btn', disabled: busy, onClick: back.onClick }, back.label || 'Back') : null,
      next.hidden ? null : h('button', { type: 'button', className: 'btn btn-primary wizard-btn', disabled: busy || next.disabled, onClick: next.onClick }, next.label || 'Next'),
    ),
  );
}
