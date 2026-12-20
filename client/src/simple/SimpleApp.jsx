import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { Dashboard } from './dashboard.js';
import AddWizard from './AddWizard.jsx';
import ReviewWizard from './ReviewWizard.jsx';
import { parseRoute, routeSearch } from './route.js';

// Simple mode: the dashboard (the person's tasks and figures), then one step-by-step screen per job.
// Every decision still goes through the existing endpoints (roles, CSRF,
// compare-and-set, audit and notes are the server's, unchanged). Tasks that
// have no wizard open the existing screen in Full view (onOpenFull).
export default function SimpleApp({ user, onError, onOpenFull }) {
  const [route, setRoute] = useState(() => parseRoute(window.location.search));
  const [tasks, setTasks] = useState(null);

  // The address bar holds the screen and the step; Back and Forward move through them.
  const go = useCallback((next, { replace = false } = {}) => {
    const search = routeSearch(next, window.location.search);
    if (replace) window.history.replaceState(null, '', search);
    else window.history.pushState(null, '', search);
    setRoute(parseRoute(search));
  }, []);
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
  // Back home: always a fresh list (never the one from before a decision).
  useEffect(() => {
    if (route.screen !== 'home') return;
    setTasks(null);
    loadTasks();
  }, [route.screen, loadTasks]);

  const home = () => go({ screen: 'home' });
  const review = (id) => go({ screen: 'review', id, step: 1 });

  const openCard = (card) => {
    if (card.open === 'review') {
      const first = tasks?.tasks?.invoices?.ids?.[0];
      if (first) review(first);
      return;
    }
    onOpenFull(card.open);
  };

  return (
    <div className="layout simple">
      <main className={`main simple-main${route.screen === 'home' ? ' simple-main-dashboard' : ' simple-main-wizard'}`}>
        {route.screen === 'review' ? (
          <ReviewWizard key={route.id} route={route} go={go} user={user} onError={onError} onExit={home} onOpenFull={onOpenFull} />
        ) : route.screen === 'add' ? (
          <AddWizard route={route} go={go} user={user} onError={onError} onExit={home} onReview={review} />
        ) : tasks ? (
          <Dashboard
            data={tasks}
            user={user}
            onReview={review}
            onReviewAll={() => tasks?.dashboard?.decisions?.[0] && review(tasks.dashboard.decisions[0].id)}
            onAdd={() => go({ screen: 'add' })}
            onMailbox={() => go({ screen: 'add', source: 'mailbox' })}
            onOpen={openCard}
            onBank={() => onOpenFull({ tab: 'bank' })}
          />
        ) : (
          <p className="hint">Loading your tasks…</p>
        )}
      </main>
    </div>
  );
}
