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
