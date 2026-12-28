/**
 * Unit Tests for Entity Resolution (resolution.js)
 *
 * Tests pure matching/merging functions:
 * - parseItems
 * - jaccardSimilarity
 * - getEffectiveMatchTime
 * - resolveMatchingOrder
 */

const resolution = loadModuleFunctions('modules/storage/resolution.js');

describe('Resolution - parseItems', () => {
  const parsed = (summary) => resolution.parseItems(summary)
    .map(({ name, details }) => `${[...name].join(' ')} | ${[...details].sort().join(' ')}`);

  for (const [summary, ...expected] of [
    ['Satin Slip Dress', 'satin slip dress | '],
    ['Satin Slip Dress - Dusty Rose, Size S', 'satin slip dress | dusty rose s'],
    ['Vintage Straight Jean Color: Navy Size: S', 'vintage straight jean | navy s'],
    ['Tank (Navy, Size S), Rib Tank (Olive) - XL', 'tank | navy s', 'rib tank | olive xl'],
    ['Soft High-Rise Pant 25" - Olive / M', 'soft high rise pant | 25 m olive'],
    ['Linen Dress, S', 'linen dress | s'],
    ['Linen Dress in Bone, Extra Small', 'linen dress | bone xs'],
    ['Linen Dress (X-Large), Linen Top - 2XL', 'linen dress | xl', 'linen top | xxl'],
    ["Women's Tops, Hosiery, and more", 'womens tops | ', 'hosiery | '],
    ['Robe d’été – Écru', 'robe dété | écru'],
    ['Purchase'],
    [''],
  ]) {
    it(`understands "${summary}"`, () => assertEqual(parsed(summary), expected, 'Items'));
  }
});

describe('Resolution - jaccardSimilarity', () => {
  it('returns 1.0 for identical sets', () => {
    const set = new Set(['apple', 'banana', 'cherry']);
    assertEqual(resolution.jaccardSimilarity(set, set), 1.0, 'Identical sets = 1.0');
  });

  it('returns 0.0 for disjoint sets', () => {
    const a = new Set(['apple', 'banana']);
    const b = new Set(['cherry', 'date']);
    assertEqual(resolution.jaccardSimilarity(a, b), 0.0, 'Disjoint sets = 0.0');
  });

  it('returns 1.0 for two empty sets', () => {
    assertEqual(resolution.jaccardSimilarity(new Set(), new Set()), 1.0, 'Both empty = 1.0');
  });

  it('returns 0.0 when one set is empty', () => {
    const a = new Set(['apple']);
    assertEqual(resolution.jaccardSimilarity(a, new Set()), 0.0, 'One empty = 0.0');
    assertEqual(resolution.jaccardSimilarity(new Set(), a), 0.0, 'Reversed = 0.0');
  });

  it('computes partial overlap correctly', () => {
    const a = new Set(['apple', 'banana', 'cherry']);
    const b = new Set(['banana', 'cherry', 'date']);
    // Intersection: {banana, cherry} = 2, Union: {apple, banana, cherry, date} = 4
    const score = resolution.jaccardSimilarity(a, b);
    assertEqual(score, 0.5, '2/4 = 0.5');
  });

  it('is symmetric', () => {
    const a = new Set(['apple', 'banana']);
    const b = new Set(['banana', 'cherry', 'date']);
    const ab = resolution.jaccardSimilarity(a, b);
    const ba = resolution.jaccardSimilarity(b, a);
    assertEqual(ab, ba, 'Symmetric');
  });
});

describe('Resolution - getEffectiveMatchTime', () => {
  it('prefers match_time', () => {
    const order = {
      match_time: '2024-01-15T00:00:00Z',
      purchase_date: '2024-01-10T00:00:00Z',
      created_at: '2024-01-05T00:00:00Z',
    };
    assertEqual(
      resolution.getEffectiveMatchTime(order),
      new Date('2024-01-15T00:00:00Z').getTime(),
      'Uses match_time'
    );
  });

  it('falls back to purchase_date', () => {
    const order = {
      purchase_date: '2024-01-10T00:00:00Z',
      created_at: '2024-01-05T00:00:00Z',
    };
    assertEqual(
      resolution.getEffectiveMatchTime(order),
      new Date('2024-01-10T00:00:00Z').getTime(),
      'Uses purchase_date'
    );
  });

  it('falls back to created_at', () => {
    const order = { created_at: '2024-01-05T00:00:00Z' };
    assertEqual(
      resolution.getEffectiveMatchTime(order),
      new Date('2024-01-05T00:00:00Z').getTime(),
      'Uses created_at'
    );
  });

  it('returns Date.now() for empty order', () => {
    const before = Date.now();
    const result = resolution.getEffectiveMatchTime({});
    const after = Date.now();
    assert(result >= before && result <= after, 'Returns current time');
  });
});

describe('Resolution - resolveMatchingOrder', () => {
  // resolveMatchingOrder calls computeNormalizedMerchant (from store.js, loaded in global scope)
  // The test harness loads it into the shared context.

  it('matches by order_id (identity match)', () => {
    const newOrder = { order_id: 'ORD-123', item_summary: 'Blue Widget' };
    const orders = {
      'key1': { order_id: 'ORD-123', item_summary: 'Blue Widget' },
    };

    const result = resolution.resolveMatchingOrder(newOrder, orders);
    assertEqual(result, 'key1', 'Matches by order_id');
  });

  it('matches by tracking_number (identity match)', () => {
    const newOrder = { tracking_number: '1Z999AA10123456784', item_summary: 'Red Widget' };
    const orders = {
      'key2': { tracking_number: '1Z999AA10123456784', item_summary: 'Red Widget' },
    };

    const result = resolution.resolveMatchingOrder(newOrder, orders);
    assertEqual(result, 'key2', 'Matches by tracking_number');
  });

  it('returns null when no match exists', () => {
    const newOrder = { order_id: 'ORD-999', item_summary: 'Unique item' };
    const result = resolution.resolveMatchingOrder(newOrder, {});
    assertEqual(result, null, 'No match returns null');
  });

  it('rejects fuzzy match when order_ids conflict', () => {
    const newOrder = {
      order_key: 'new_key',
      order_id: 'ORD-111',
      normalized_merchant: 'amazon.com',
      item_summary: 'Nike Air Max 270 Running Shoes Size 10',
      match_time: '2024-01-15T00:00:00Z',
    };
    const orders = {
      'existing_key': {
        order_key: 'existing_key',
        order_id: 'ORD-222',
        normalized_merchant: 'amazon.com',
        item_summary: 'Nike Air Max 270 Running Shoes Size 10',
        match_time: '2024-01-15T00:00:00Z',
      },
    };
    const stats = {};

    const result = resolution.resolveMatchingOrder(
      newOrder, orders, stats
    );
    assertEqual(result, null, 'Rejects conflicting order_ids');
    assertEqual(stats.conflict_reject, 1, 'Tracks conflict rejection');
  });

  it('fuzzy matches similar items from same merchant within time window', () => {
    const newOrder = {
      order_key: 'new_key',
      normalized_merchant: 'amazon.com',
      item_summary: 'Nike Air Max 270 Running Shoes Size 10 Black',
      match_time: '2024-01-15T00:00:00Z',
    };
    const orders = {
      'existing_key': {
        order_key: 'existing_key',
        normalized_merchant: 'amazon.com',
        item_summary: 'Nike Air Max 270 Running Shoes Size 10 Black',
        match_time: '2024-01-16T00:00:00Z',
      },
    };
    const stats = {};

    const result = resolution.resolveMatchingOrder(
      newOrder, orders, stats
    );
    assertEqual(result, 'existing_key', 'Fuzzy matches identical items');
    assertEqual(stats.fuzzy_match, 1, 'Tracks fuzzy match');
  });

  it('rejects fuzzy match when items are too different', () => {
    const newOrder = {
      order_key: 'new_key',
      normalized_merchant: 'amazon.com',
      item_summary: 'Samsung Galaxy S24 Ultra Phone',
      match_time: '2024-01-15T00:00:00Z',
    };
    const orders = {
      'existing_key': {
        order_key: 'existing_key',
        normalized_merchant: 'amazon.com',
        item_summary: 'Apple MacBook Pro Laptop Computer',
        match_time: '2024-01-15T00:00:00Z',
      },
    };

    const result = resolution.resolveMatchingOrder(
      newOrder, orders
    );
    assertEqual(result, null, 'Rejects dissimilar items');
  });

  it('rejects fuzzy match outside time window', () => {
    const newOrder = {
      order_key: 'new_key',
      normalized_merchant: 'amazon.com',
      item_summary: 'Nike Air Max 270 Running Shoes Size 10 Black',
      match_time: '2024-01-01T00:00:00Z',
    };
    const orders = {
      'existing_key': {
        order_key: 'existing_key',
        normalized_merchant: 'amazon.com',
        item_summary: 'Nike Air Max 270 Running Shoes Size 10 Black',
        match_time: '2024-02-01T00:00:00Z',  // 31 days later
      },
    };

    const result = resolution.resolveMatchingOrder(
      newOrder, orders
    );
    assertEqual(result, null, 'Rejects match outside 14-day window');
  });

  it('increments stats counters on no_match', () => {
    const stats = {};
    const newOrder = {
      order_key: 'new_key',
      merchant_domain: 'target.com',
      item_summary: 'Completely Different Gadget Device',
      match_time: '2024-01-15T00:00:00Z',
    };
    const orders = {
      'other_key': {
        order_key: 'other_key',
        merchant_domain: 'target.com',
        item_summary: 'Unrelated Kitchen Appliance Blender',
        match_time: '2024-01-15T00:00:00Z',
      },
    };
    resolution.resolveMatchingOrder(newOrder, orders, stats);
    assertEqual(stats.no_match, 1, 'Tracks no_match');
  });
});

describe('Resolution - tracking-number conflict guard', () => {
  // Two genuinely DISTINCT orders of the same product (a reorder), same
  // merchant, 9 days apart, neither with an order_id, but with DIFFERENT
  // tracking numbers (proof they are different shipments/orders). Without the
  // tracking guard, the order-id conflict guard only fires when BOTH have
  // order_ids, so this falls straight to item-text Jaccard (1.0 here) and
  // merges — silently dropping one order and its return window.
  it('does NOT merge two distinct same-item reorders that have different tracking numbers', () => {
    const existing = {
      order_key: 'charmin_jan01',
      normalized_merchant: 'amazon.com',
      item_summary: 'Charmin Ultra Strong Toilet Paper 6 Mega Rolls',
      tracking_number: 'TRK-AAA',
      match_time: '2024-01-01T00:00:00Z',
    };
    const newOrder = {
      order_key: 'charmin_jan10',
      normalized_merchant: 'amazon.com',
      item_summary: 'Charmin Ultra Strong Toilet Paper 6 Mega Rolls',
      tracking_number: 'TRK-BBB',
      match_time: '2024-01-10T00:00:00Z',
    };
    const orders = { charmin_jan01: existing };

    const result = resolution.resolveMatchingOrder(
      newOrder, orders
    );
    assertEqual(result, null,
      'Different tracking numbers mean different orders — must not fuzzy-merge');
  });

  it('STILL merges same-order emails when only one side has a tracking number', () => {
    // The order-confirmation email (no tracking yet) and the later shipping
    // email (tracking T1) of the SAME order, no shared order_id. The guard
    // only fires when BOTH sides have tracking, so this legitimate same-order
    // merge must be unaffected.
    const confirmation = {
      order_key: 'order_confirm',
      normalized_merchant: 'boutique.com',
      item_summary: 'Hand Poured Soy Candle Lavender Vanilla',
      match_time: '2024-01-01T00:00:00Z',
    };
    const shipping = {
      order_key: 'order_ship',
      normalized_merchant: 'boutique.com',
      item_summary: 'Hand Poured Soy Candle Lavender Vanilla',
      tracking_number: 'T1-ONLY',
      match_time: '2024-01-03T00:00:00Z',
    };
    const orders = { order_confirm: confirmation };

    const result = resolution.resolveMatchingOrder(
      shipping, orders
    );
    assertEqual(result, 'order_confirm',
      'One-sided tracking does not block a legit same-order fuzzy merge');
  });
});

describe('Resolution - an email without an order number', () => {
  const at = (day) => new Date(Date.UTC(2026, 10, day, 17)).toISOString();
  const order = (order_key, item_summary, day, more = {}) => ({
    order_key,
    order_id: order_key,
    merchant_domain: 'thistle.example',
    item_summary,
    purchase_date: at(day),
    match_time: at(day),
    order_status: 'active',
    source_email_ids: [`${order_key}-ordered`],
    ...more,
  });
  const email = (item_summary, day, more = {}) => ({
    ...order('new', item_summary, day), order_id: undefined, source_email_ids: ['new'], ...more,
  });
  const orderOf = (incoming, ...stored) => resolution.resolveMatchingOrder(
    incoming,
    Object.fromEntries(stored.map((o) => [o.order_key, o])),
  );

  it('is not about the same dress in another size or color', () => {
    const small = order('A1', 'Satin Slip Dress - Navy / S', 1);
    assertEqual(orderOf(email('Satin Slip Dress - Navy / M', 5), small), null, 'Another size');
    assertEqual(orderOf(email('Satin Slip Dress - Olive / S', 5), small), null, 'Another color');
    assertEqual(orderOf(email('Satin Slip Dress (Navy) Size: S', 5), small), 'A1', 'The same, written differently');
  });

  it('is about the same item if only the wording differs', () => {
    const stored = [
      order('A1', 'Harbor Cardigan in Driftwood, medium', 1),
      order('A2', 'Harbor Cardigan in Fog, medium', 2),
      order('A3', 'Harbor Cardigan in Driftwood, X-Large', 3),
      order('A4', 'Harbor Pullover in Driftwood, medium', 4),
    ];
    for (const [text, expected] of [
      ['Harbor Cardigan (Driftwood, medium)', 'A1'],
      ['Harbor Cardigan - Driftwood / M', 'A1'],
      ['Harbor Cardigan (Fog, medium)', 'A2'],
      ['Harbor Cardigan (Driftwood, XL)', 'A3'],
      ['Harbor Pullover (Driftwood, medium)', 'A4'],
      ['Harbor Pullover', 'A4'],
      ['Harbor Cardigan (Driftwood, large)', null],
      ['Harbor Cardigan (Fog, small)', null],
    ]) assertEqual(orderOf(email(text, 6), ...stored), expected, text);
  });

  it('is about the order whose items fit best', () => {
    const stored = [
      order('A1', 'Ribbed Tank Dress - Black / S', 1),
      order('A2', 'Ribbed Tank - Black / S', 2),
      order('A3', 'Ribbed Tank - Black / S, Linen Short - Olive / S', 3),
    ];
    assertEqual(orderOf(email('Ribbed Tank - Black / S', 6), ...stored), 'A2', 'Only the tank');
    assertEqual(orderOf(email('Ribbed Tank', 6), ...stored), 'A2', 'Without its color and size');
    assertEqual(orderOf(email('Linen Short - Olive / S', 6), ...stored), 'A3', 'One of two packages');
  });

  it('is about the order that has not arrived, if the same thing was ordered twice', () => {
    const first = order('A1', 'Ribbed Tank - Black / S', 1, { delivery_date: at(4) });
    const second = order('A2', 'Ribbed Tank - Black / S', 8);
    const arrived = email('Ribbed Tank - Black / S', 12, { delivery_date: at(12) });
    assertEqual(orderOf(arrived, first, second), 'A2', 'Arrived');
    assertEqual(orderOf(email('Ribbed Tank - Black / S', 9), first, second), 'A2', 'Shipped');
  });

  it('is not about an order placed after it was sent', () => {
    assertEqual(orderOf(email('Ribbed Tank - Black / S', 5), order('A1', 'Ribbed Tank - Black / S', 8)), null, 'Too early');
  });

  it('is about a parcel that was expected weeks after the order', () => {
    const preorder = order('A1', 'Wool Coat - Camel / S', 1, { estimated_delivery_date: at(28) });
    assertEqual(orderOf(email('Wool Coat - Camel / S', 29), preorder), 'A1', 'As expected');
  });

  it('names no item: is about the only order it can be about', () => {
    const [one, two] = [order('A1', 'Wool Coat', 1), order('A2', 'Ribbed Tank', 2)];
    assertEqual(orderOf(email('Purchase', 5), one), 'A1', 'One order');
    assertEqual(orderOf(email('Purchase', 5), one, two), null, 'Two orders');
  });
});

describe('Resolution - two shops that use the same order number', () => {
  const order = (merchant, order_id, more = {}) => ({
    order_key: `${merchant}::${order_id}`,
    order_id,
    merchant_domain: merchant,
    merchant_display_name: merchant,
    item_summary: 'Linen Dress',
    ...more,
  });
  const matches = (one, other) => resolution.resolveMatchingOrder(
    { ...one, order_key: 'new' }, { [other.order_key]: other },
  ) === other.order_key;

  it('keeps them apart if the number is short', () => {
    assertEqual(matches(order('thistle.example', '1187'), order('bramble.example', '1187')), false, 'Two shops');
    assertEqual(matches(order('thistle.example', '1187'), order('thistle.example', '1187')), true, 'One shop');
  });

  it('knows a shop that writes from two addresses', () => {
    const name = { merchant_display_name: 'ILIA Beauty' };
    assertEqual(matches(order('iliabeauty.com', '1187', name), order('shopifyemail.com', '1187', name)), true, 'The same name');
    assertEqual(matches(order('iliabeauty.com', 'ILIA-12345'), order('shopifyemail.com', 'ilia-12345')), true, 'A long number');
  });
});
