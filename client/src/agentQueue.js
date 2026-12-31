// The agent's waiting work (server: services/reread.js): invoices to read again with a busy AI, or a
// step it did not finish. On Vercel nothing runs between requests, so an open page keeps it going:
// while something waits it asks the server to do the next due step, every few seconds, and stops
// when nothing is left. It asks again when a screen opens.

import { useEffect, useRef } from 'react';

export const AGENT_WAKE = 'foa:agent-wake'; // a screen opened, or an open invoice is waiting
export const AGENT_PROGRESS = 'foa:agent-progress'; // the agent did something: lists may have changed
export const wakeAgentQueue = () => window.dispatchEvent(new Event(AGENT_WAKE));

const MIN_MS = 4000;
const MAX_MS = 15000;
/** When to ask again after an answer, in ms, or null: nothing waits. */
export const nextAskMs = (q) => (q?.waiting > 0 ? Math.min(MAX_MS, Math.max(MIN_MS, q.nextInMs ?? MIN_MS)) : null);
export const madeProgress = (q) => Object.entries(q?.did || {}).some(([what, n]) => what !== 'waiting' && n > 0);

/** `askServer`: api.agentQueue. `onProgress`: the agent did something. */
export function useAgentQueue(userId, askServer, onProgress) {
  const latest = useRef(null);
  latest.current = { askServer, onProgress };
  useEffect(() => {
    if (!userId) return undefined;
    let timer = null;
    let asking = false;
    let stopped = false;
    let before = 0;
    const ask = async () => {
      if (asking || stopped) return;
      clearTimeout(timer);
      asking = true;
      let next = null;
      try {
        const q = await latest.current.askServer();
        // The scheduled tick or another person's page may have done it: fewer waiting counts too.
        if (!stopped && (madeProgress(q) || q.waiting < before)) {
          latest.current.onProgress();
          window.dispatchEvent(new Event(AGENT_PROGRESS));
        }
        before = q.waiting;
        next = nextAskMs(q);
      } catch {
        next = before > 0 ? MAX_MS : null; // never an error on screen: it is background work
      } finally {
        asking = false;
      }
      if (!stopped && next !== null) timer = setTimeout(ask, next);
    };
    window.addEventListener(AGENT_WAKE, ask);
    ask();
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener(AGENT_WAKE, ask);
    };
  }, [userId]);
}
