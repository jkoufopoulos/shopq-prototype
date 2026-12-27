/**
 * Orders that a first scan finds weeks after they were placed, and emails that
 * arrive while a scan is still running.
 */

const { makeApp, MINUTE, DAY } = require('./fake-app.js');

const card = (details) => ({
  merchant: 'Allbirds', merchant_domain: 'allbirds.com', item_summary: 'Wool Runner', ...details,
});

describe('Older orders - purchase date', () => {
  const scanOne = async (details) => {
    const app = makeApp();
    app.gmail.receive('shoes', { ageMs: 5 * DAY });
    app.backend.answer = () => card({ source_email_ids: ['shoes'], ...details });
    const received = new Date(app.clock.now - 5 * DAY).toISOString();
    await app.scan();
    return { order: (await app.store.getAllOrders())[0], received };
  };

  it('is the date of the email if the email names none', async () => {
    const { order, received } = await scanOne({});
    assertEqual(order.purchase_date, received, 'Not the day of the scan');
    assertEqual(order.match_time, received, 'Compared with other orders by this date');
  });

  it('is the date in the email if there is one', async () => {
    const { order } = await scanOne({ order_date: '2026-01-02T00:00:00' });
    assertEqual(order.purchase_date, '2026-01-02T00:00:00', 'What the shop says');
  });
});

describe('Older orders - an email that arrives during a scan', () => {
  it('is found by the next scan', async () => {
    const app = makeApp();
    app.gmail.receive('first');
    app.backend.answer = (email) => {
      if (email.email_id === 'first') {
        app.clock.advance(MINUTE);
        app.gmail.receive('during', { ageMs: 0 });
        app.clock.advance(MINUTE);
      }
      return 'ok';
    };
    await app.scan();
    app.clock.advance(10 * MINUTE);
    await app.scan('manual');

    assertEqual(app.backend.sentIds, ['first', 'during'], 'Both were checked, once');
  });
});

describe('Older orders - saved with a masked number by an older version', () => {
  const rescan = async (...order_numbers) => {
    const app = makeApp();
    app.gmail.receive('coat');
    app.backend.answer = () => card({
      source_email_ids: ['coat'], order_number: '[PHONE]8', item_summary: 'Sneakers',
    });
    await app.scan();
    const [saved] = await app.store.getAllOrders();
    await app.store.updateOrderStatus(saved.order_key, 'returned');

    for (const order_id of order_numbers) {
      await app.store.upsertOrder({
        ...saved, order_key: `allbirds.com::${order_id}`, order_id, order_status: 'active',
      });
    }
    return (await app.store.getAllOrders()).map((o) => [o.order_id, o.order_status]);
  };

  it('get their real number, and no copy, when the email is read again', async () => {
    assertEqual(await rescan('53512345678'), [['53512345678', 'returned']], 'Still one, still returned');
  });

  it('lose the mask if the number cannot be told', async () => {
    assertEqual(await rescan(undefined), [[undefined, 'returned']], 'Still one, still returned');
  });

  it('stay one order on every later scan', async () => {
    assertEqual(await rescan(undefined, undefined, '53512345678'), [['53512345678', 'returned']],
      'Still one, still returned');
  });

  it('are not mixed up with another order of the same item', async () => {
    const app = makeApp();
    const save = (key, order_id, email) => app.store.upsertOrder({
      order_key: key, order_id, source_email_ids: [email], merchant_domain: 'zara.com',
      merchant_display_name: 'Zara', item_summary: 'black wool coat', order_status: 'active',
      purchase_date: '2026-01-10T00:00:00',
    });
    await save('numbered', '53598765430', 'second');
    await save('masked', '[PHONE]8', 'first');
    await save('again', undefined, 'first');

    const emails = (await app.store.getAllOrders()).map((o) => [o.order_id, o.source_email_ids]);
    assertEqual(emails, [['53598765430', ['second']], [undefined, ['first']]], 'Each keeps its email');
  });
});

describe('Older orders - an order without a number, read again with a new one', () => {
  it('does not take over the new order', async () => {
    const app = makeApp();
    const save = (order) => app.store.upsertOrder({
      merchant_domain: 'zara.com', merchant_display_name: 'Zara', order_status: 'active',
      purchase_date: '2026-01-10T00:00:00', ...order,
    });
    await save({ order_key: 'jeans', item_summary: 'Black jeans', source_email_ids: ['n1'] });
    await app.store.updateOrderStatus('jeans', 'returned');
    // The server put both emails on one card, because of the word they share.
    await save({
      order_key: 'coat', order_id: '53512345678', item_summary: 'Black wool coat',
      source_email_ids: ['k1', 'n1'],
    });

    const orders = (await app.store.getAllOrders()).map((o) => [o.item_summary, o.order_status]);
    assertEqual(orders, [['Black jeans', 'returned'], ['Black wool coat', 'active']], 'Coat shows');
  });
});

describe('Older orders - Apple', () => {
  const { filterEmail } = loadModuleFunctions('modules/pipeline/filter.js');
  const isBlocked = (from) => filterEmail(from, 'Your order is confirmed', '').blocked;

  it('lets the Apple Store through, but not App Store receipts', () => {
    assertEqual(isBlocked('Apple Store <order_acknowledgment@orders.apple.com>'), false, 'Store');
    assertEqual(isBlocked('Apple <no_reply@email.apple.com>'), true, 'Receipts');
    assertEqual(isBlocked('Apple <appleid@id.apple.com>'), true, 'Account');
  });
});
