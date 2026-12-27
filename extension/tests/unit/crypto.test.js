/**
 * Crypto Tests — double-encryption / decrypt-failure amplifier
 *
 * crypto.js is loaded via the sandbox. getEncryptionKey() persists its key
 * material in chrome.storage.local, so tests supply a stateful mock (the
 * default shared stub is a no-op that would hand out a fresh key per call and
 * break the encrypt→decrypt round-trip).
 */

function makeStatefulChromeStorage() {
  const data = {};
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
        set: async (obj) => { Object.assign(data, obj); },
      },
    },
  };
}

describe('Crypto - no double-encryption (decrypt-failure amplifier)', () => {
  it('does not re-encrypt a field already marked _encrypted', async () => {
    const chromeMock = makeStatefulChromeStorage();
    const crypto = loadModuleFunctions('modules/storage/crypto.js', { chrome: chromeMock });

    // First encryption, as a fresh order is stored.
    const once = await crypto.encryptOrder({ order_id: 'ABC-123', amount: 42 });
    assert(once.amount_encrypted === true, 'amount is flagged encrypted after first pass');
    const ciphertextOnce = once.amount;

    // Re-encrypting an already-encrypted order is exactly what upsertOrder's
    // whole-map re-encrypt does to an entry whose decrypt failed and left
    // `_encrypted: true` + ciphertext in place. It MUST be a no-op on fields
    // already marked encrypted — otherwise the value is double-encrypted and a
    // single decrypt can never recover the plaintext again.
    const twice = await crypto.encryptOrder(once);
    assertEqual(twice.amount, ciphertextOnce,
      'already-encrypted amount is left untouched (not double-encrypted)');
    assertEqual(twice.order_id, once.order_id,
      'already-encrypted order_id is left untouched');

    // A single decrypt still recovers the originals.
    const back = await crypto.decryptOrder(twice);
    assertEqual(back.amount, 42, 'single decrypt recovers the original amount');
    assertEqual(back.order_id, 'ABC-123', 'single decrypt recovers the original order_id');
  });

  it('gives digits-only text back as the same text, not as a number', async () => {
    const crypto = loadModuleFunctions('modules/storage/crypto.js', {
      chrome: makeStatefulChromeStorage(),
    });
    const order = { order_id: '3412345678', tracking_number: '9400111899223197428490', amount: 25 };

    const back = await crypto.decryptOrder(await crypto.encryptOrder(order));

    assertEqual(back, order, 'Order number, tracking number and amount are unchanged');
  });

  it('round-trips a normal encrypt → decrypt (regression guard for the fix)', async () => {
    const chromeMock = makeStatefulChromeStorage();
    const crypto = loadModuleFunctions('modules/storage/crypto.js', { chrome: chromeMock });

    const enc = await crypto.encryptOrder({ order_id: 'XYZ-9', tracking_number: '1Z999', amount: 7.5 });
    assert(enc.amount !== 7.5, 'amount is actually encrypted');
    const dec = await crypto.decryptOrder(enc);
    assertEqual(dec.amount, 7.5, 'amount round-trips');
    assertEqual(dec.order_id, 'XYZ-9', 'order_id round-trips');
    assertEqual(dec.tracking_number, '1Z999', 'tracking_number round-trips');
  });
});

describe('Crypto - values locked with a key that is gone', () => {
  // Until 2026-12-21 the key was lost on every restart, but the orders were not.
  async function orderWithLostKey() {
    const chromeMock = makeStatefulChromeStorage();
    const crypto = loadModuleFunctions('modules/storage/crypto.js', { chrome: chromeMock });
    const stored = await crypto.encryptOrder({ order_id: 'A1', amount: 42, item_summary: 'Mug' });
    await chromeMock.storage.local.set({ encryption_key_material: undefined });
    return { chromeMock, crypto, stored };
  }

  it('are left out, so that they are not shown, compared or read again', async () => {
    const { crypto, stored } = await orderWithLostKey();
    const order = await crypto.decryptOrder(stored);
    assertEqual(order, { item_summary: 'Mug' }, 'Only what can be read');
    assertEqual(await crypto.decryptOrder(await crypto.encryptOrder(order)), order, 'Same after saving');
  });

  it('are kept if the key could not be loaded this time', async () => {
    const { chromeMock, crypto, stored } = await orderWithLostKey();
    chromeMock.storage.local.get = async () => { throw new Error('storage is busy'); };
    assertEqual(await crypto.decryptOrder(stored), stored, 'Nothing is thrown away');
  });

  it('do not come from saving several orders at once on a new install', async () => {
    const crypto = loadModuleFunctions('modules/storage/crypto.js', { chrome: makeStatefulChromeStorage() });
    const ids = ['A1', 'A2', 'A3', 'A4'];
    const stored = await Promise.all(ids.map((order_id) => crypto.encryptOrder({ order_id })));
    const back = await Promise.all(stored.map((order) => crypto.decryptOrder(order)));
    assertEqual(back.map((order) => order.order_id), ids, 'All were locked with the same key');
  });

  it('do not keep an order apart from its later emails', async () => {
    const { makeApp } = require('./fake-app.js');
    const chromeMock = makeStatefulChromeStorage();
    const crypto = loadModuleFunctions('modules/storage/crypto.js', { chrome: chromeMock });
    const { store, chrome } = makeApp();
    const lost = await crypto.encryptOrder({
      order_key: 'k-old', user_id: 'u', merchant_domain: 'allbirds.com', merchant_display_name: 'Allbirds',
      normalized_merchant: 'allbirds', order_id: 'A1', item_summary: 'Wool Runner Mizzle Shoes',
      order_status: 'active', source_email_ids: ['m1'], purchase_date: '2026-01-10', match_time: '2026-01-10',
    });
    await chrome.storage.local.set({
      orders_by_key: { 'k-old': lost }, order_keys_by_merchant: { allbirds: ['k-old'] },
    });
    const { order_id_encrypted, ...details } = lost;
    await store.upsertOrder({
      ...details, order_key: 'k-new', order_id: 'A1', source_email_ids: ['m2'], purchase_date: '2026-01-11',
    });
    const orders = await store.getAllOrders();
    assertEqual(orders.length, 1, 'One order');
    assertEqual(orders[0].order_id, 'A1', 'With its number again');
  });
});
