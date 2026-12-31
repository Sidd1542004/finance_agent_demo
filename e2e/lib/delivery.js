// Did any email reach a real supplier? Two setups are safe: the simulated outbox (nothing is
// emailed), and the server's own test recipient (TEST_EMAIL_RECIPIENT, as the server reports it to
// administrators). Anything else is a problem. Addresses are not written in the messages: the
// report is shared, and the test recipient is a real person's mailbox.

const same = (a, b) => Boolean(a && b) && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

/** What is wrong with how the server is set up to deliver (`delivery` of GET /api/payment-notices), or null. */
export function setupProblem(server) {
  if (server?.mode === 'simulated_outbox') return null;
  if (server?.mode === 'test_recipient') return server.testRecipient ? null : 'the server does not say who the test recipient is';
  return `the server's email delivery is "${server?.mode ?? 'not reported'}"`;
}

/** What is wrong with where one sent email went, or null. `to`: the supplier it was meant for. */
export function deliveryProblem({ to, delivery }, server) {
  const { mode, deliveredTo = null } = delivery || {};
  if (mode === 'simulated_outbox') return deliveredTo ? 'it is marked as simulated, but was delivered to an address' : null;
  if (mode === 'test_recipient') {
    if (!deliveredTo) return 'it does not say who received it';
    if (same(deliveredTo, to)) return 'it was delivered to the supplier’s address';
    return same(deliveredTo, server?.testRecipient) ? null : 'it was delivered to an address that is not the test recipient';
  }
  if (!mode) return 'it does not say how it was delivered';
  return deliveredTo && !same(deliveredTo, to) ? `it was delivered to another address ("${mode}")` : `it was delivered to the supplier’s address ("${mode}")`;
}
