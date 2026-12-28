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
  for (const [number, subject, body] of [
    ['902099465521', 'Your order 902099465521 has been canceled', 'You have not been charged.'],
    ['BBY01-806600112233', 'Order canceled', 'Your order has been canceled.\n\nOrder number: BBY01-806600112233'],
    ['1187', 'Your order has been cancelled', 'Order #1187 has been cancelled as you asked.'],
  ]) {
    it(`knows the order numbers of other shops: ${number}`, async () => {
      const app = makeApp();
      const order = (shop) => ({
        order_key: shop,
        order_id: number,
        order_status: 'active',
        merchant_domain: `${shop}.example`,
        merchant_display_name: shop,
        source_email_ids: [],
      });
      app.gmail.receive('cancelled', { from: 'Thistle <orders@thistle.example>', subject, body, purchase: false });
      await app.store.upsertOrder(order('thistle'));
      if (number === '1187') await app.store.upsertOrder(order('bramble'));
      await app.scan();
      const status = Object.fromEntries((await app.store.getAllOrders()).map((o) => [o.order_key, o.order_status]));
      assertEqual(status.thistle, 'cancelled', 'Cancelled');
      if (number === '1187') assertEqual(status.bramble, 'active', 'Another shop with the same number');
    });
  }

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

  it('reads one that the filter would skip, without uploading it', async () => {
    const app = await makeCancelledOrder({
      purchase: true,
      body: `Your refund is on its way. We cancelled order ${ORDER_ID} as you asked.`,
    });

    await app.scan();

    assertEqual(await statusOf(app), 'cancelled', 'Order is cancelled');
    assertEqual(app.backend.sentIds, [], 'Nothing was uploaded');
  });

  it('counts for an older order that a large first scan reaches later', async () => {
    const app = makeApp({ config: { MAX_MESSAGES_PER_SCAN_CYCLE: 1 } });
    app.gmail.receive('old-order', { ageMs: 5 * HOUR });
    app.gmail.receive('cancellation', {
      subject: 'Your order has been cancelled',
      body: `Hello,\n\nOrder ${ORDER_ID} was cancelled.`,
    });
    app.backend.answer = (email) => (email.email_id === 'old-order'
      ? { merchant: 'Amazon', merchant_domain: 'amazon.com', order_number: ORDER_ID } : 'ok');

    await app.scan('manual');
    assertEqual(app.backend.sentIds, ['cancellation'], 'The order is not read yet');
    await app.scan('manual');

    assertEqual(await statusOf(app), 'cancelled', 'Never tracked');
  });

  it('does not keep saying that emails are waiting once the order was checked', async () => {
    const app = makeApp();
    app.gmail.receive('stuck');
    app.backend.answer = () => 'error';
    await app.scan();
    app.gmail.receive('cancellation', {
      ageMs: MINUTE,
      subject: 'Your order has been cancelled',
      body: `Order ${ORDER_ID} was cancelled.`,
    });
    app.backend.answer = (email) => (email.email_id === 'stuck' ? 'error' : 'ok');
    app.clock.advance(HOUR);
    await app.scan();

    assertEqual(Object.keys(await app.store.getRetryQueue()), ['stuck'], 'Only the unanswered email');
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
    'Amazon says that an item was cancelled': {
      subject: 'Item cancelled successfully',
      body: `Item cancelled successfully. Order ${ORDER_ID}.`,
    },
    'a refund does not say that it covers everything': {
      subject: `Refund issued for order ${ORDER_ID}`,
      body: 'We have issued your refund.',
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

describe('Cancelled mail - the same item ordered again', () => {
  // A large first scan reads the newest emails first, one per scan here.
  for (const [when, config] of [['', {}], [', and is read first', { MAX_MESSAGES_PER_SCAN_CYCLE: 1 }]]) {
  it(`is a new order, even if its email shows no number${when}`, async () => {
    const app = makeApp({ config });
    app.gmail.receive('first', { ageMs: 5 * HOUR });
    app.gmail.receive('cancellation', {
      ageMs: 4 * HOUR,
      subject: 'Your order has been cancelled',
      body: `Order ${ORDER_ID} has been cancelled.`,
    });
    app.gmail.receive('again', { ageMs: 3 * HOUR });
    app.backend.answer = ({ email_id }) => (email_id === 'cancellation' ? 'ok' : {
      id: email_id,
      merchant: 'Amazon',
      merchant_domain: 'amazon.com',
      item_summary: 'Blue ceramic desk lamp',
      order_number: email_id === 'first' ? ORDER_ID : null,
      source_email_ids: [email_id],
    });

    for (let i = 0; i < 4; i++) await app.scan('manual');

    const statuses = (await app.store.getAllOrders()).map((order) => order.order_status);
    assertEqual(statuses.sort(), ['active', 'cancelled'], 'Only the first one is cancelled');
  });
  }
});

for (const N of [ORDER_ID, '1187', '902099465521', 'BBY01-806600112233']) {
describe(`Cancelled mail - wording, order ${N}`, () => {
  const { findCancelledOrders } = loadModuleFunctions('modules/sync/scanner.js');

  const cancelled = [
    [`Your order ${N} has been canceled`, ''],
    [`Your Amazon.com order (#${N}) has been cancelled`, ''],
    [`Cancelled: ${N}`, ''],
    [`Order ${N} cancelled`, ''],
    ['Your cancellation', `Amazon.com Hello Jo, We're writing to let you know that your order has been canceled. Order #${N}`],
    ['Your order has been cancelled', `Order #${N}. Your refund arrives in 3 to 5 days.`],
    ['Your order has been cancelled', `Order #${N}. You may also like other items.`],
    ['Your order has been cancelled', `Hello,\n\nOrder #${N}\nIf you have questions, contact us.`],
    ['Your cancellation', `Your order has been successfully canceled. You just canceled order #${N}.`],
    ['Your cancellation', `We’ve cancelled your order ${N}. You will not be charged.`],
    ['Your cancellation', `We're sorry. Your order ${N} was\ncancelled because we were unable to process your payment.`],
    [`Your Thistle & Co. order ${N} has been cancelled`, ''],
    ['Your cancellation', `We have cancelled your order as per customer's request. Order number: ${N}`],
  ];
  for (const [subject, body] of cancelled) {
    it(`cancels: ${subject} / ${body.replace(/\s+/g, ' ')}`, () => {
      assertEqual(findCancelledOrders(subject, body, 'Thistle & Co.'), [N], 'The order is cancelled');
    });
  }

  const kept = [
    `Order ${N} can no longer be cancelled.`,
    `We weren't able to cancel order ${N}.`,
    `Your order ${N} won't be cancelled.`,
    `Your order ${N} has not been cancelled.`,
    `Your order ${N} has been partially cancelled.`,
    `Your order ${N} was cancelled in part.`,
    `Part of your order ${N} was cancelled.`,
    `A product in your order ${N} was cancelled.`,
    `The lamp from order ${N} has been cancelled.`,
    `Your return for order ${N} was cancelled.`,
    `We cancelled part of your order ${N}.`,
    `We cancelled an item from your order ${N}.`,
    `If your order was cancelled, you get a refund. Order ${N}`,
    `Once we confirm that your order has been cancelled, we email you. Order ${N}`,
    `Your previous order was cancelled. Your new order ${N} ships today.`,
    `Your order has been cancelled. See orders ${N} and 112-7654321-7654321.`,
    `We've cancelled your order ${N}. One item has already shipped and could not be cancelled.`,
    `Your order ${N} was cancelled. The lamp will arrive on Friday.`,
    `Your order ${N} was cancelled by accident. We have reactivated it.`,
    `Your order has been cancelled. Your items are now in order ${N}.`,
    `Your order has been cancelled. We moved your lamp to order ${N}.`,
    `Your order has been cancelled. Your most recent order is ${N}.`,
    `Thanks for your order ${N}. If your Amazon.com order was cancelled, you will not be charged.`,
    `Order ${N}. In case your order was cancelled, you will not be charged.`,
    `Order ${N}. In the event that your order has been cancelled, we will email you.`,
    `Order ${N}. Learn why your order was cancelled.`,
    `Order ${N}. You will be notified as soon as your order has been cancelled.`,
    `Order ${N}. If we cannot verify your payment details within the next two business days, or your order was cancelled by the seller, you will not be charged.`,
    `An item in your recent order ${N} was cancelled.`,
    `One item from your recent Amazon order ${N} has been cancelled.`,
    `Part of your recent order ${N} has been cancelled.`,
    `A product in your Amazon Fresh order ${N} was cancelled.`,
    `1 item from Amazon order ${N} was cancelled.`,
    `An item in your Amazon.com order ${N} was cancelled.`,
    `Your order ${N} has been cancelled for the following item: Lamp. The other items ship today.`,
    `Your order ${N} was cancelled except for the lamp.`,
    `We've cancelled your order ${N} in part.`,
    `We have cancelled your order ${N} partially.`,
    `We've cancelled your order items. Order ${N}`,
    `We've cancelled your order ${N} item Lamp.`,
    `We've cancelled your order's gift wrap. Order ${N}`,
    `You cancelled your order return. Order ${N}`,
    `We've cancelled your order change request. Order ${N}`,
    `Your order has been cancelled. We placed a new order for you: ${N}.`,
    `Your previous Amazon order was cancelled. Your new order ${N} ships today.`,
    `Your first order was cancelled. Your new order ${N} ships today.`,
    `Your replacement order has been cancelled. Original order: ${N}. Please keep the item.`,
    `Your order ${N} was cancelled by mistake. We have restored it.`,
    `You asked whether we cancelled your order ${N}. It has already shipped.`,
    `Order ${N} is on its way.`,
    `The request to have your order ${N} cancelled was declined.`,
    `Your return of order ${N} has been cancelled.`,
    `Express delivery of your order ${N} was cancelled. It will arrive Friday.`,
    `Express delivery for your recent order ${N} was cancelled. It will arrive Friday.`,
    `The return for your recent order ${N} was cancelled.`,
    `Order ${N}: 1 item cancelled`,
    `Your order has been cancelled. Call 800-555-0148 or write to 12 Main St, New York, NY 10001.`,
    `Your orders ${N} and 51188 are here. Your order has been cancelled.`,
    ``,
  ];
  it('ignores what an order confirmation says about cancellations', () => {
    const body = `Your order has been cancelled. Order ${N}`;
    assertEqual(findCancelledOrders('Your Amazon.com order', body), [], 'Nothing is cancelled');
  });

  for (const body of kept) {
    it(`keeps: ${body}`, () => {
      assertEqual(findCancelledOrders('Your cancellation', body), [], 'Nothing is cancelled');
    });
  }
});
}
