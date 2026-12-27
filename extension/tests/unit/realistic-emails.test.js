/**
 * Every email of an order in a scan batch of its own, so that the extension has
 * to put the order together. The cards are what the server makes of the emails
 * in tests/eval/realistic_emails.py (see record_realistic.py there).
 */

const { makeApp, HOUR } = require('./fake-app.js');
const orders = require('../../../tests/eval/fixtures/realistic-cards.json');

async function scanInOrder(cards) {
  const app = makeApp({ config: { BATCH_CHUNK_SIZE: 1 } });
  const byEmail = Object.fromEntries(cards.map((card) => [card.source_email_ids[0], card]));
  cards.forEach((card, i) => {
    app.gmail.receive(card.source_email_ids[0], { ageMs: (cards.length - i) * HOUR });
  });
  app.backend.answer = (email) => byEmail[email.email_id];
  await app.scan();
  return app.store.getAllOrders();
}

describe('Realistic emails - an order put together by the extension', () => {
  for (const { name, expected, cards } of orders
    .filter((order) => order.expected.return_by && !order.known_gap)) {
    const found = cards.filter(Boolean);
    const directions = found.length > 1
      ? { 'oldest email first': found, 'newest email first': [...found].reverse() }
      : { 'one email': found };
    for (const [direction, inOrder] of Object.entries(directions)) {
      it(`${name}: ${direction}`, async () => {
        const stored = await scanInOrder(inOrder);
        assertEqual(stored.length, 1, 'One order');
        const [order] = stored;
        assertEqual(order.return_by_date.slice(0, 10), expected.return_by, 'The deadline');
        assertEqual(order.order_id, expected.number, 'The order number');
        assertEqual(order.delivery_date?.slice(0, 10) || null, expected.delivered, 'When it arrived');
        // If each email names another product, the last one is shown.
        if (expected.item) assert(order.item_summary !== 'Purchase', `Named: ${order.item_summary}`);
      });
    }
  }
});

const card = (email, details) => ({
  merchant: 'Allbirds', merchant_domain: 'allbirds.com', item_summary: 'Wool Runner', order_number: 'A1',
  source_email_ids: [email], confidence: 'estimated', delivered: false, ...details,
});

describe('Realistic emails - deadlines that must not be replaced', () => {
  it('a date the store named stays when the delivery is known', async () => {
    const cards = [
      card('a', { return_by_date: '2027-01-31T00:00:00', confidence: 'exact' }),
      card('b', { delivery_date: '2026-01-10T00:00:00', delivered: true, return_by_date: '2026-02-09T00:00:00' }),
    ];
    for (const inOrder of [cards, [...cards].reverse()]) {
      const [order] = await scanInOrder(inOrder);
      assertEqual(order.return_by_date, '2027-01-31T00:00:00', 'The date from the email');
      assertEqual(order.deadline_confidence, 'exact', 'Not an estimate');
    }
  });

  const ARRIVED = { delivery_date: '2026-01-10T00:00:00', delivered: true, return_by_date: '2026-02-09T00:00:00' };
  const disagreeing = {
    'two return windows': [
      { ...ARRIVED, return_window_days: 30 },
      { return_window_days: 14, return_by_date: '2026-01-15T00:00:00' }, '2026-01-24'],
    'two dates from the store': [
      { confidence: 'exact', return_by_date: '2026-03-31T00:00:00' },
      { confidence: 'exact', return_by_date: '2026-02-20T00:00:00' }, '2026-02-20'],
    'two estimates': [
      { merchant_domain: 'shop.example', return_by_date: '2026-02-14T00:00:00' },
      { merchant_domain: 'shop.example', return_by_date: '2026-02-10T00:00:00' }, '2026-02-10'],
    'a store that counts from the order date': [
      { merchant_domain: 'macys.com', order_date: '2026-01-01T00:00:00', return_window_days: 30, return_by_date: '2026-01-31T00:00:00' },
      { ...ARRIVED, merchant_domain: 'macys.com', order_date: '2026-01-01T00:00:00' }, '2026-01-31'],
  };
  for (const [name, [one, other, expected]] of Object.entries(disagreeing)) {
    it(`${name} give the earlier deadline, in any order`, async () => {
      const cards = [card('a', one), card('b', other)];
      for (const inOrder of [cards, [...cards].reverse()]) {
        const [order] = await scanInOrder(inOrder);
        assertEqual(order.return_by_date.slice(0, 10), expected, 'The deadline');
      }
    });
  }

  it('a product name from any email is used', async () => {
    const cards = [card('a', {}), card('b', { item_summary: 'Purchase' })];
    for (const inOrder of [cards, [...cards].reverse()]) {
      assertEqual((await scanInOrder(inOrder))[0].item_summary, 'Wool Runner', 'Not "Purchase"');
    }
  });

  it('a date the user entered is replaced by no email, only by the user', async () => {
    const app = makeApp();
    const order = {
      order_key: 'k', order_id: 'A1', user_id: 'u', merchant_domain: 'shop.example', merchant_display_name: 'Shop',
      order_status: 'active', item_summary: 'Mug', source_email_ids: [], purchase_date: '2026-01-01',
    };
    const save = (date, entered) => app.store.upsertOrder({
      ...order, return_by_date: date, deadline_confidence: 'exact', return_by_date_entered: entered,
    });
    await save('2026-02-01');
    await save('2026-03-01', true);
    assertEqual((await save('2026-02-10')).return_by_date, '2026-03-01', 'An email with an earlier date');
    assertEqual((await save('2026-04-01', true)).return_by_date, '2026-04-01', 'The user, again');
  });

  it('a server that does not say whether it was delivered still works', async () => {
    const [order] = await scanInOrder([
      card('a', { delivered: undefined, delivery_date: '2026-01-10T00:00:00', return_by_date: '2026-02-09T00:00:00' }),
    ]);
    assertEqual(order.delivery_date, '2026-01-10T00:00:00', 'As before');
  });

  it('two records of one order that are merged later keep the arrival', async () => {
    const app = makeApp();
    const record = (details) => ({
      user_id: 'u', merchant_domain: 'shop.example', merchant_display_name: 'Shop', order_status: 'active',
      deadline_confidence: 'estimated', purchase_date: '2026-01-01', source_email_ids: [], ...details,
    });
    await app.store.upsertOrder(record({
      order_key: 'k1', order_id: 'A1', item_summary: 'Blue Mug', return_window_days: 14,
      estimated_delivery_date: '2026-01-12', return_by_date: '2026-01-26',
    }));
    await app.store.upsertOrder(record({
      order_key: 'k2', order_id: 'B2', item_summary: 'Red Lamp',
      delivery_date: '2026-01-08', return_by_date: '2026-02-07',
    }));
    const merged = await app.store.mergeOrders('k1', 'k2');
    assertEqual(merged.delivery_date, '2026-01-08', 'The day it arrived');
    assertEqual(merged.return_by_date, '2026-01-22', '14 days from that day');
  });
});
