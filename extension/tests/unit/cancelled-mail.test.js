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
  body = `We cancelled order ${ORDER_ID} as you asked.`,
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
    body,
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

  for (const purchase of [false, true]) {
    const where = purchase ? 'under Purchases' : 'elsewhere';
    it(`counts for an order whose email had to be tried again (cancellation ${where})`, async () => {
      const app = makeApp();
      const lateOrder = '112-7654321-7654321';
      app.gmail.receive('late-order');
      app.gmail.receive('cancelled-late', {
        subject: 'Your order has been cancelled',
        body: `Order ${lateOrder} was cancelled.`,
        purchase,
      });
      app.backend.answer = (email) => (email.email_id === 'late-order' ? 'error' : 'ok');
      await app.scan();

      app.backend.answer = () => ({
        merchant: 'Amazon', merchant_domain: 'amazon.com', order_number: lateOrder,
      });
      app.clock.advance(HOUR);
      await app.scan();

      assertEqual(await statusOf(app, lateOrder), 'cancelled', 'No reminder for a cancelled order');
      assertEqual(app.backend.sentIds.filter((id) => id === 'cancelled-late').length, purchase ? 1 : 0,
        'The cancellation is not uploaded again');
      assertEqual(await app.store.getRetryQueue(), {}, 'Nothing is left to retry');
    });
  }
});

// Losing an order is worse than showing a cancelled one: its deadline passes unnoticed.
describe('Cancelled mail - an order that is still on its way stays', () => {
  const stillActive = {
    'the cancellation did not go through': {
      subject: 'Your cancellation request',
      body: `Order ${ORDER_ID} couldn’t be cancelled because it has already shipped.`,
    },
    'the shop has only received the request': {
      subject: 'Your cancellation request',
      body: `We received your request to cancel order ${ORDER_ID}. We will let you know.`,
    },
    'only one of its items was cancelled': {
      subject: 'Cancellation',
      body: `1 item in your order ${ORDER_ID} has been cancelled.`,
    },
    'only one of its items was refunded': {
      subject: 'Refund issued',
      body: `We refunded the lamp from order ${ORDER_ID}.`,
    },
    'the email is about another order': {
      subject: 'Your order has been cancelled',
      body: `Order 112-7654321-7654321 has been cancelled. Your order ${ORDER_ID} ships today.`,
    },
  };
  for (const [reason, email] of Object.entries(stillActive)) {
    it(reason, async () => {
      const app = await makeCancelledOrder(email);

      await app.scan();

      assertEqual(await statusOf(app), 'active', 'Order is still tracked');
    });
  }
});
