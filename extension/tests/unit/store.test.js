/**
 * Storage Store Tests — backfill-completion flag
 *
 * store.js is loaded via the sandbox like scanner.js. Since the shared
 * chrome.storage.local stub is a no-op (always returns {}), this test
 * supplies its own stateful in-memory mock via the `overrides` parameter
 * so get/set round-trip correctly within a single test.
 */

function makeStatefulChromeStorage() {
  const data = {};
  const sessionData = {};
  return {
    storage: {
      local: {
        get: async (keys) => {
          if (typeof keys === 'string') return { [keys]: data[keys] };
          if (Array.isArray(keys)) {
            const result = {};
            for (const k of keys) result[k] = data[k];
            return result;
          }
          return { ...data };
        },
        set: async (obj) => {
          Object.assign(data, obj);
        },
      },
      // crypto.js's getEncryptionKey() persists key material here.
      session: {
        get: async (keys) => {
          if (typeof keys === 'string') return { [keys]: sessionData[keys] };
          return { ...sessionData };
        },
        set: async (obj) => Object.assign(sessionData, obj),
      },
    },
  };
}

describe('Store - getBackfillComplete / setBackfillComplete', () => {
  it('defaults to false when never set', async () => {
    const chromeMock = makeStatefulChromeStorage();
    const store = loadModuleFunctions('modules/storage/store.js', { chrome: chromeMock });
    const result = await store.getBackfillComplete();
    assertEqual(result, false, 'Defaults to false');
  });

  it('returns true after being set true', async () => {
    const chromeMock = makeStatefulChromeStorage();
    const store = loadModuleFunctions('modules/storage/store.js', { chrome: chromeMock });
    await store.setBackfillComplete(true);
    const result = await store.getBackfillComplete();
    assertEqual(result, true, 'Reflects the set value');
  });

  it('can be set back to false', async () => {
    const chromeMock = makeStatefulChromeStorage();
    const store = loadModuleFunctions('modules/storage/store.js', { chrome: chromeMock });
    await store.setBackfillComplete(true);
    await store.setBackfillComplete(false);
    const result = await store.getBackfillComplete();
    assertEqual(result, false, 'Can be reset');
  });
});

describe('Store - upsertOrder deadline reanchor guard', () => {
  it('keeps the existing return_by_date when a later email supplies a new delivery_date but the reanchor recompute comes back unknown', async () => {
    // Reproduces the Sown Again / SA#89210 case: the order-confirmation email
    // gets a real estimated return_by_date; a later delivery-confirmation
    // email for the same order has no return-policy text of its own and a
    // merchant_domain (a Shopify ESP relay domain) that matches no merchant
    // rule, so computeReturnByDate() can only return UNKNOWN for it. Merging
    // in that delivery_date must not destroy the already-known deadline.
    const chromeMock = makeStatefulChromeStorage();
    const store = loadModuleFunctions('modules/storage/store.js', {
      chrome: chromeMock,
      computeReturnByDate: async () => ({ return_by_date: null, deadline_confidence: 'unknown' }),
      resolveMatchingOrder: () => null,
    });

    await store.upsertOrder({
      order_key: 'sownagain::SA#89210',
      order_id: 'SA#89210',
      merchant_domain: 'shopifyemail.com',
      merchant_display_name: 'Sown Again',
      item_summary: 'MUSCLE HALF CROP, HENLEY LONGSLEEVE',
      return_by_date: '2026-12-06T00:00:00.000Z',
      deadline_confidence: 'estimated',
      source_email_ids: ['msg-confirmation'],
    });

    const result = await store.upsertOrder({
      order_key: 'sownagain::SA#89210',
      order_id: 'SA#89210',
      merchant_domain: 'shopifyemail.com',
      merchant_display_name: 'Sown Again',
      item_summary: 'MUSCLE HALF CROP, HENLEY LONGSLEEVE',
      delivery_date: '2026-11-14T00:00:00.000Z',
      return_by_date: null,
      deadline_confidence: 'unknown',
      source_email_ids: ['msg-delivery'],
    });

    assertEqual(result.return_by_date, '2026-12-06T00:00:00.000Z',
      'Keeps the deadline from the earlier email instead of wiping it to null');
    assertEqual(result.deadline_confidence, 'estimated', 'Keeps the earlier confidence level too');
  });

  it('still applies the reanchored deadline when the recompute succeeds', async () => {
    const chromeMock = makeStatefulChromeStorage();
    const store = loadModuleFunctions('modules/storage/store.js', {
      chrome: chromeMock,
      computeReturnByDate: async () => ({ return_by_date: '2027-01-13T00:00:00.000Z', deadline_confidence: 'estimated' }),
      resolveMatchingOrder: () => null,
    });

    await store.upsertOrder({
      order_key: 'nike::N123',
      order_id: 'N123',
      merchant_domain: 'nike.com',
      merchant_display_name: 'Nike',
      item_summary: 'Air Max 90',
      return_by_date: '2026-12-10T00:00:00.000Z',
      deadline_confidence: 'estimated',
      source_email_ids: ['msg-confirmation'],
    });

    const result = await store.upsertOrder({
      order_key: 'nike::N123',
      order_id: 'N123',
      merchant_domain: 'nike.com',
      merchant_display_name: 'Nike',
      item_summary: 'Air Max 90',
      delivery_date: '2026-12-14T00:00:00.000Z',
      return_by_date: null,
      deadline_confidence: 'unknown',
      source_email_ids: ['msg-delivery'],
    });

    assertEqual(result.return_by_date, '2027-01-13T00:00:00.000Z',
      'A successful recompute still replaces the old estimate with the better one');
  });
});
