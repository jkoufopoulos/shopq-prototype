/**
 * The search for cancelled orders matches any email with "cancelled" in its
 * subject, whether or not it is about shopping. What only that search finds is
 * read in the browser and never sent to the server.
 */

const { makeApp, MINUTE, HOUR } = require('./fake-app.js');

const ORDER_ID = '112-1234567-1234567';

/** An order that is being tracked, and the email that says it was cancelled. */
async function makeCancelledOrder({
  purchase = false,
  subject = 'Your order has been cancelled',
} = {}) {
  const app = makeApp();
  await app.store.upsertOrder({
    order_key: 'lamp',
    order_id: ORDER_ID,
    order_status: 'active',
    merchant_domain: 'amazon.com',
    merchant_display_name: 'Amazon',
    source_email_ids: [],
  });
  app.gmail.receive('cancelled-lamp', {
    subject,
    body: `We cancelled order ${ORDER_ID} as you asked.`,
    purchase,
  });
  return app;
}

const statusOf = async (app, orderId = ORDER_ID) =>
  (await app.store.findOrderByOrderId(orderId))?.order_status;

describe('Cancelled mail - privacy', () => {
  it('never uploads an email that has nothing to do with shopping', async () => {
    const app = makeApp();
    app.gmail.receive('order');
    app.gmail.receive('doctor', {
      subject: 'Your appointment has been cancelled',
      body: 'Your appointment at the clinic on Tuesday has been cancelled.',
      purchase: false,
    });

    await app.scan();

    assertEqual(app.backend.sentIds, ['order'], 'Only the purchase is uploaded');
  });

  it('does not upload it after a failed read either', async () => {
    const app = await makeCancelledOrder();
    app.gmail.intercept = (path) => (path.includes('/messages/cancelled-lamp')
      ? app.gmail.failure(500, 'backendError') : undefined);
    await app.scan();
    assertEqual(await statusOf(app), 'active', 'The email could not be read yet');

    app.gmail.intercept = () => undefined;
    app.clock.advance(HOUR);
    await app.scan();

    assertEqual(await statusOf(app), 'cancelled', 'Read on the second try');
    assertEqual(app.backend.sentIds, [], 'Nothing was uploaded');
    assertEqual(await app.store.getRetryQueue(), {}, 'Nothing is left to retry');
  });
});

describe('Cancelled mail - it still works', () => {
  it('stops tracking the order when only the text of the email names it', async () => {
    const app = await makeCancelledOrder();

    await app.scan();

    assertEqual(await statusOf(app), 'cancelled', 'Order is cancelled');
    assertEqual(app.backend.sentIds, [], 'Nothing was uploaded');
  });

  it('knows the American spelling', async () => {
    const app = await makeCancelledOrder({ subject: 'Your order has been canceled' });

    await app.scan();

    assertEqual(await statusOf(app), 'cancelled', 'Order is cancelled');
  });

  it('still uploads a cancellation that Gmail files under Purchases', async () => {
    const app = await makeCancelledOrder({ purchase: true });

    await app.scan();

    assertEqual(app.backend.sentIds, ['cancelled-lamp'], 'Checked by the server');
  });

  it('counts for an order the daily limit held back until the next day', async () => {
    const app = await makeCancelledOrder();
    const lateOrder = '112-7654321-7654321';
    app.gmail.receive('late-order');
    app.gmail.receive('cancelled-late', {
      subject: 'Order cancellation',
      body: `Order ${lateOrder} was cancelled.`,
      purchase: false,
    });
    app.backend.answer = () => 'daily_limit';
    await app.scan();

    app.backend.answer = () => ({
      merchant: 'Amazon', merchant_domain: 'amazon.com', order_number: lateOrder,
    });
    app.clock.advance(HOUR + MINUTE);
    await app.scan();

    assertEqual(await statusOf(app, lateOrder), 'cancelled', 'Cancelled as soon as it is known');
  });
});
