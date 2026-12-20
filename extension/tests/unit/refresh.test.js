/**
 * Refresh/Trigger Logic Tests
 *
 * refresh.js is loaded via the sandbox like scanner.js. scanPurchases(),
 * getBackfillComplete(), and setBackfillComplete() are mocked per test via
 * the `overrides` parameter since they live in other modules.
 */

describe('Refresh - triggerScan backfill window override', () => {
  it('uses the FULL window when backfill is not yet complete, even for a periodic trigger', async () => {
    let scanPurchasesCalledWith = null;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => false,
      setBackfillComplete: async () => {},
      scanPurchases: async (opts) => {
        scanPurchasesCalledWith = opts;
        return { success: true, stats: { capped: false } };
      },
    });

    // PERIODIC window is 3 days; backfill-in-progress should override it to FULL (60).
    await refresh.triggerScan(3, 'periodic');

    assertEqual(scanPurchasesCalledWith.window_days, 60,
      'Overrides the periodic 3-day window with the full 60-day backfill window');
  });

  it('uses the caller-requested window once backfill is complete', async () => {
    let scanPurchasesCalledWith = null;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => true,
      setBackfillComplete: async () => {},
      scanPurchases: async (opts) => {
        scanPurchasesCalledWith = opts;
        return { success: true, stats: { capped: false } };
      },
    });

    await refresh.triggerScan(3, 'periodic');

    assertEqual(scanPurchasesCalledWith.window_days, 3,
      'Uses the normal periodic window once backfill is complete');
  });

  it('marks backfill complete after a full-window cycle finishes uncapped', async () => {
    let setCompleteCalledWith = null;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => false,
      setBackfillComplete: async (value) => { setCompleteCalledWith = value; },
      scanPurchases: async () => ({ success: true, stats: { capped: false } }),
    });

    await refresh.triggerScan(3, 'periodic');

    assertEqual(setCompleteCalledWith, true, 'Flips backfillComplete to true');
  });

  it('does not mark backfill complete when the cycle was capped', async () => {
    let setCompleteCalled = false;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => false,
      setBackfillComplete: async () => { setCompleteCalled = true; },
      scanPurchases: async () => ({ success: true, stats: { capped: true } }),
    });

    await refresh.triggerScan(3, 'periodic');

    assert(!setCompleteCalled, 'Does not flip backfillComplete while still capped');
  });
});
