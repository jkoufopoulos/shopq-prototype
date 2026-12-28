/**
 * Emails that show no order number, at a store with several orders that look
 * alike. Which order an email is about must not depend on what is read first.
 */

const { makeApp } = require('./fake-app.js');

const at = (day) => `2026-11-${String(day).padStart(2, '0')}T12:00:00`;

const record = (email, item_summary, more) => ({
  order_key: `thistle.example::${more.order_id || `email::${email}`}`,
  merchant_domain: 'thistle.example',
  merchant_display_name: 'Thistle',
  normalized_merchant: 'thistle.example',
  item_summary,
  order_status: 'active',
  source_email_ids: [email],
  return_window_days: 30,
  ...more,
});

const small = record('small', 'Linen Dress - Navy / S', { order_id: 'T-10011', purchase_date: at(1) });
const medium = record('medium', 'Linen Dress - Navy / M', { order_id: 'T-10012', purchase_date: at(2) });
const again = record('again', 'Linen Dress - Navy / S', { order_id: 'T-10055', purchase_date: at(14) });
const arrivals = [
  record('small-arrived', 'Linen Dress - Navy / S', { purchase_date: at(5), delivery_date: at(5) }),
  record('medium-arrived', 'Linen Dress - Navy / M', { purchase_date: at(7), delivery_date: at(7) }),
  record('again-arrived', 'Linen Dress - Navy / S', { purchase_date: at(18), delivery_date: at(18) }),
];

async function save(...records) {
  const app = makeApp();
  for (const one of records) await app.store.upsertOrder(structuredClone(one));
  await app.store.deduplicateStoredOrders(new Set(['thistle.example']));
  return (await app.store.getAllOrders())
    .map((o) => [o.order_id, (o.delivery_date || '').slice(0, 10), o.item_summary].join(' ')).sort();
}

describe('Similar orders - emails without an order number', () => {
  const expected = [
    'T-10011 2026-11-05 Linen Dress - Navy / S',
    'T-10012 2026-11-07 Linen Dress - Navy / M',
    'T-10055 2026-11-18 Linen Dress - Navy / S',
  ];
  const orders = [small, medium, again];

  it('reach the right order, whichever is read first', async () => {
    assertEqual(await save(...orders, ...arrivals), expected, 'Orders first');
    assertEqual(await save(...arrivals, ...orders), expected, 'Emails first');
    assertEqual(await save(...[...arrivals, ...orders].reverse()), expected, 'Newest first');
  });

  it('change nothing when they are read again', async () => {
    assertEqual(await save(...orders, ...arrivals, ...arrivals, ...orders), expected, 'Read twice');
  });

  it('keep the fuller name', async () => {
    const shipped = record('shipped', 'Linen Dress', { order_id: 'T-10011', purchase_date: at(2) });
    assertEqual(await save(small, shipped), ['T-10011  Linen Dress - Navy / S'], 'Confirmation first');
    assertEqual(await save(shipped, small), ['T-10011  Linen Dress - Navy / S'], 'Shipping email first');
  });

  it('are new orders if the item was ordered again after it arrived', async () => {
    const [first, second] = [3, 12].map((day) => record(`day-${day}`, 'Silk Scarf', { purchase_date: at(day) }));
    const arrived = record('arrived', 'Silk Scarf', { purchase_date: at(6), delivery_date: at(6) });
    assertEqual((await save(first, arrived, second)).length, 2, 'Two scarves');
  });
});

describe('Similar orders - a cancellation saved by an older version', () => {
  it('still counts', async () => {
    const app = makeApp();
    await app.chrome.storage.local.set({ cancelled_order_ids: ['112-7654321-7654321'] });
    await app.store.upsertOrder(record('late', 'Lamp', { order_id: '112-7654321-7654321', purchase_date: at(1) }));
    assertEqual((await app.store.getAllOrders())[0].order_status, 'cancelled', 'Cancelled');
  });
});
