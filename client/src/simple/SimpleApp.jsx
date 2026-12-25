import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { Dashboard } from './dashboard.js';
import AddWizard from './AddWizard.jsx';
import ReviewWizard from './ReviewWizard.jsx';
import PaymentRunWizard from './PaymentRunWizard.jsx';
import ScheduledPayments from './ScheduledPayments.jsx';
import { SuppliersPage, BankChangeWizard, ProposeBankWizard } from './BankDetails.jsx';
import { EmailsPage, EmailWizard } from './SupplierEmails.jsx';
import { ReconcileWizard, ReportsPage } from './Reconcile.jsx';
import { parseRoute, routeSearch } from './route.js';
import { InvoicesPage, InvoicePage } from './InvoicesBrowse.jsx';
import PaymentHistory from './PaymentHistory.jsx';
import { mayUseFullView } from './browse.js';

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

export default function SimpleApp({ user, onError, onOpenFull, onScreen = () => {} }) {
  const [route, setRoute] = useState(() => parseRoute(window.location.search, user));
  const [tasks, setTasks] = useState(null);

  // The address bar holds the screen and the step; Back and Forward move through them.
  const go = useCallback(
    (next, { replace = false } = {}) => {
      const search = routeSearch(next, window.location.search);
      if (replace) window.history.replaceState(null, '', search);
      else window.history.pushState(null, '', search);
      setRoute(parseRoute(search, user));
    },
    [user],
  );
  useEffect(() => {
    const onPop = () => setRoute(parseRoute(window.location.search, user));
    window.addEventListener('popstate', onPop);
    // Keep view=simple in the address so a reload stays in Simple mode.
    window.history.replaceState(null, '', routeSearch(parseRoute(window.location.search, user), window.location.search));
    return () => window.removeEventListener('popstate', onPop);
  }, [user]);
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
    if (card.key === 'supplierQueries') return go(card.open?.invoiceId ? { screen: 'invoice', id: card.open.invoiceId } : { screen: 'invoices' });
    if (TASK_SCREEN[card.key]) return go(TASK_SCREEN[card.key]);
    // Every task has a Simple screen; Full view only for administrators.
    if (mayUseFullView(user)) onOpenFull(card.open);
    else home();
  };

  const common = { route, go, user, onError, onExit: home };
  const s = route.screen;
  let body;
  const openInvoice = (id) => go({ screen: 'invoice', id });
  if (s === 'review') body = <ReviewWizard key={route.id} {...common} onOpenFull={mayUseFullView(user) ? onOpenFull : null} />;
  else if (s === 'invoice') body = <InvoicePage key={route.id} {...common} onExit={() => go({ screen: 'invoices' })} onReview={review} />;
  else if (s === 'add') body = <AddWizard {...common} onReview={review} />;
  else if (s === 'payments') body = <PaymentRunWizard {...common} />;
  else if (s === 'scheduled')
    body = <ScheduledPayments user={user} onError={onError} onExit={home} onRunPayments={() => go({ screen: 'payments' })} onHistory={() => go({ screen: 'payment-history' })} />;
  else if (s === 'payment-history') body = <PaymentHistory user={user} onError={onError} onExit={home} onScheduled={() => go({ screen: 'scheduled' })} />;
  else if (s === 'suppliers') body = <SuppliersPage user={user} onError={onError} onExit={home} go={go} />;
  else if (s === 'bank-change') body = <BankChangeWizard key={route.abn} {...common} />;
  else if (s === 'propose-bank') body = <ProposeBankWizard key={route.abn} {...common} />;
  else if (s === 'emails') body = <EmailsPage user={user} onError={onError} onExit={home} go={go} />;
  else if (s === 'email') body = <EmailWizard key={route.id} {...common} />;
  else if (s === 'reconcile') body = <ReconcileWizard user={user} onError={onError} onExit={home} />;
  else if (s === 'reports') body = <ReportsPage user={user} onError={onError} onExit={home} />;
  else if (!tasks) body = <p className="hint">Loading your tasks…</p>;
  else if (s === 'invoices')
    body = (
      <InvoicesPage data={tasks} user={user} onReview={review} onOpen={openInvoice} onAdd={() => go({ screen: 'add' })} onEmails={() => go({ screen: 'emails' })} onExit={home} />
    );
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
        onOpenInvoice={(id) => go({ screen: 'invoice', id })}
      />
    );

  return (
    <div className="layout simple">
      <main className={`main simple-main${WIZARD_SCREENS.includes(s) ? ' simple-main-wizard' : ' simple-main-dashboard'}`}>{body}</main>
    </div>
  );
}
