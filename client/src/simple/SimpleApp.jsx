import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { Home } from './home.js';
import { parseRoute, routeSearch } from './route.js';

// Simple mode: the person's tasks, then one step-by-step screen per job.
// Every decision still goes through the existing endpoints (roles, CSRF,
// compare-and-set, audit and notes are the server's, unchanged). Tasks that
// have no wizard open the existing screen in Full view (onOpenFull).
export default function SimpleApp({ user, onError, onOpenFull }) {
  const [route, setRoute] = useState(() => parseRoute(window.location.search));
  const [tasks, setTasks] = useState(null);

  // The address bar holds the screen and the step; Back and Forward move through them.
  useEffect(() => {
    const onPop = () => setRoute(parseRoute(window.location.search));
    window.addEventListener('popstate', onPop);
    // Keep view=simple in the address so a reload stays in Simple mode.
    window.history.replaceState(null, '', routeSearch(parseRoute(window.location.search), window.location.search));
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const loadTasks = useCallback(
    () =>
      api
        .myTasks()
        .then(setTasks)
        .catch((err) => onError(err.message)),
    [onError],
  );
  useEffect(() => {
    if (route.screen === 'home') loadTasks();
  }, [route.screen, loadTasks]);

  const openCard = (card) => {
    if (card.open === 'review') {
      const first = tasks?.tasks?.invoices?.ids?.[0];
      if (first) onOpenFull({ tab: 'invoices', invoiceId: first });
      return;
    }
    onOpenFull(card.open);
  };

  return (
    <div className="layout simple">
      <main className="main simple-main">
        {tasks ? <Home data={tasks} user={user} onOpen={openCard} onAdd={() => onOpenFull({ tab: 'invoices' })} /> : <p className="hint">Loading your tasks…</p>}
      </main>
    </div>
  );
}
