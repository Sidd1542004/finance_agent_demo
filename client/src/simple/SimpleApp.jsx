import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { hasRole } from '../format.js';
import { Dashboard, Decisions } from './dashboard.js';
import AddWizard from './AddWizard.jsx';
import ReviewWizard from './ReviewWizard.jsx';
import PaymentRunWizard from './PaymentRunWizard.jsx';
import ScheduledPayments from './ScheduledPayments.jsx';
import { SuppliersPage, BankChangeWizard, ProposeBankWizard } from './BankDetails.jsx';
import { EmailsPage, EmailWizard } from './SupplierEmails.jsx';
import { ReconcileWizard, ReportsPage } from './Reconcile.jsx';
import { parseRoute, routeSearch } from './route.js';

// Simple mode: the dashboard (the person's tasks and figures), then one
// step-by-step screen per job. Every decision still goes through the existing
// endpoints (roles, CSRF, compare-and-set, audit and notes are the server's,
// unchanged).
const WIZARD_SCREENS = ['review', 'add', 'payments', 'bank-change', 'propose-bank', 'email'];

// The dashboard's other tasks open their Simple screen.
const TASK_SCREEN = {
  payments: { screen: 'payments' },
  supplierEmails: { screen: 'emails' },
  bankChanges: { screen: 'suppliers' },
  bankLines: { screen: 'reconcile' },
};

function InvoicesPage({ data, user, onReview, onAdd, onEmails, onExit }) {
  const rows = data?.dashboard?.decisions || [];
  return (
    <div className="flow-page cc">
      <button type="button" className="link wizard-exit" onClick={onExit}>
        ← Back to my tasks
      </button>
      <div className="cc-hello">
        <h1>Invoices</h1>
        <div className="cc-hello-actions">
          {hasRole(user, 'reviewer') && (
            <button type="button" className="cc-btn" onClick={onEmails}>
              Supplier emails
            </button>
          )}
          {hasRole(user, 'reviewer') && (
            <button type="button" className="cc-btn cc-btn-primary" onClick={onAdd}>
              Add an invoice
            </button>
          )}
        </div>
      </div>
      <Decisions rows={rows} onReview={onReview} onReviewAll={() => rows[0] && onReview(rows[0].id)} />
    </div>
  );
}

export default function SimpleApp({ user, onError, onOpenFull, onScreen = () => {} }) {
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
  useEffect(() => onScreen(route.screen), [route.screen, onScreen]);

  const loadTasks = useCallback(
    () =>
      api
        .myTasks()
        .then(setTasks)
        .catch((err) => onError(err.message)),
    [onError],
  );
  // The dashboard and the invoices page: always a fresh list (never the one from before a decision).
  useEffect(() => {
    if (route.screen !== 'home' && route.screen !== 'invoices') return;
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
    if (card.key === 'supplierQueries' && card.open?.invoiceId) return review(card.open.invoiceId);
    if (TASK_SCREEN[card.key]) return go(TASK_SCREEN[card.key]);
    onOpenFull(card.open);
  };

  const common = { route, go, user, onError, onExit: home };
  const s = route.screen;
  let body;
  if (s === 'review') body = <ReviewWizard key={route.id} {...common} onOpenFull={onOpenFull} />;
  else if (s === 'add') body = <AddWizard {...common} onReview={review} />;
  else if (s === 'payments') body = <PaymentRunWizard {...common} />;
  else if (s === 'scheduled') body = <ScheduledPayments user={user} onError={onError} onExit={home} onRunPayments={() => go({ screen: 'payments' })} />;
  else if (s === 'suppliers') body = <SuppliersPage user={user} onError={onError} onExit={home} go={go} />;
  else if (s === 'bank-change') body = <BankChangeWizard key={route.abn} {...common} />;
  else if (s === 'propose-bank') body = <ProposeBankWizard key={route.abn} {...common} />;
  else if (s === 'emails') body = <EmailsPage user={user} onError={onError} onExit={home} go={go} />;
  else if (s === 'email') body = <EmailWizard key={route.id} {...common} />;
  else if (s === 'reconcile') body = <ReconcileWizard user={user} onError={onError} onExit={home} />;
  else if (s === 'reports') body = <ReportsPage user={user} onError={onError} onExit={home} />;
  else if (!tasks) body = <p className="hint">Loading your tasks…</p>;
  else if (s === 'invoices')
    body = <InvoicesPage data={tasks} user={user} onReview={review} onAdd={() => go({ screen: 'add' })} onEmails={() => go({ screen: 'emails' })} onExit={home} />;
  else
    body = (
      <Dashboard
        data={tasks}
        user={user}
        onReview={review}
        onReviewAll={() => tasks?.dashboard?.decisions?.[0] && review(tasks.dashboard.decisions[0].id)}
        onAdd={() => go({ screen: 'add' })}
        onMailbox={() => go({ screen: 'add', source: 'mailbox' })}
        onOpen={openCard}
        onBank={() => go({ screen: 'reconcile' })}
      />
    );

  return (
    <div className="layout simple">
      <main className={`main simple-main${WIZARD_SCREENS.includes(s) ? ' simple-main-wizard' : ' simple-main-dashboard'}`}>{body}</main>
    </div>
  );
}
