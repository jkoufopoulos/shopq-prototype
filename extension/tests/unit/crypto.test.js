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
