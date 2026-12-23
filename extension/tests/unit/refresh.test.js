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
    let setCompleteCalledWith = 'not called';
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => false,
      setBackfillComplete: async (value) => { setCompleteCalledWith = value; },
      scanPurchases: async () => ({ success: true, stats: { capped: true } }),
    });

    await refresh.triggerScan(3, 'periodic');

    assertEqual(setCompleteCalledWith, false,
      'Re-arms backfillComplete to false while still capped (idempotent here since it was already false)');
  });

  it('re-arms a stale backfillComplete=true flag when a later scan comes back capped', async () => {
    // Regression test: a scan can complete uncapped (flipping the flag true)
    // before the backlog later grows past the per-cycle cap again (e.g. the
    // Gemini-outage scenario — scans completed "uncapped" by volume while
    // silently producing zero real orders). A subsequent capped result must
    // re-arm the flag so backfill chaining resumes, not stay silently stuck.
    let setCompleteCalledWith = 'not called';
    let alarmStarted = false;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => true,
      setBackfillComplete: async (value) => { setCompleteCalledWith = value; },
      scanPurchases: async () => ({ success: true, stats: { capped: true } }),
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: {
          create: () => { alarmStarted = true; },
          clear: () => {},
          get: async () => null,
        },
        tabs: { get: async () => ({}), sendMessage: async () => {} },
        runtime: { id: 'test-extension-id' },
      },
    });

    await refresh.triggerScan(30, 'manual');

    assertEqual(setCompleteCalledWith, false, 'Resets the stale true flag back to false');
    assert(alarmStarted, 'Starts the backfill alarm so chaining resumes');
  });
});

describe('Refresh - backfill alarm', () => {
  it('onBackfillAlarm() stops the alarm without scanning when backfill is already complete', async () => {
    let alarmCleared = null;
    let scanPurchasesCalled = false;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => true,
      setBackfillComplete: async () => {},
      scanPurchases: async () => { scanPurchasesCalled = true; return { success: true, stats: { capped: false } }; },
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: { create: () => {}, clear: (name) => { alarmCleared = name; }, get: async () => null },
        tabs: { get: async () => ({}), sendMessage: async () => {} },
        runtime: { id: 'test-extension-id' },
      },
    });

    const result = await refresh.onBackfillAlarm();

    assertEqual(result, null, 'Returns null without scanning');
    assert(!scanPurchasesCalled, 'Does not trigger a scan once backfill is complete');
    assertEqual(alarmCleared, 'returnwatch_backfill_scan', 'Stops the backfill alarm');
  });

  it('onBackfillAlarm() triggers a backfill-windowed scan when backfill is incomplete', async () => {
    let scanPurchasesCalledWith = null;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => false,
      setBackfillComplete: async () => {},
      scanPurchases: async (opts) => { scanPurchasesCalledWith = opts; return { success: true, stats: { capped: true } }; },
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: { create: () => {}, clear: () => {}, get: async () => null },
        tabs: { get: async () => ({}), sendMessage: async () => {} },
        runtime: { id: 'test-extension-id' },
      },
    });

    await refresh.onBackfillAlarm();

    assertEqual(scanPurchasesCalledWith.window_days, 60, 'Scans the full 60-day backfill window');
    assertEqual(scanPurchasesCalledWith.incremental, true, 'Still incremental, same as every other trigger');
  });

  it('handleAlarm() dispatches the backfill alarm to onBackfillAlarm()', async () => {
    let scanPurchasesCalled = false;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => false,
      setBackfillComplete: async () => {},
      scanPurchases: async () => { scanPurchasesCalled = true; return { success: true, stats: { capped: false } }; },
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: { create: () => {}, clear: () => {}, get: async () => null },
        tabs: { get: async () => ({}), sendMessage: async () => {} },
        runtime: { id: 'test-extension-id' },
      },
    });

    refresh.handleAlarm({ name: 'returnwatch_backfill_scan' });
    // handleAlarm() doesn't await onBackfillAlarm() — flush its promise chain.
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert(scanPurchasesCalled, 'Routes the backfill alarm to onBackfillAlarm(), which triggers a scan');
  });

  it('triggerScan() starts the backfill alarm when a cycle comes back still capped', async () => {
    let alarmCreatedWith = null;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => false,
      setBackfillComplete: async () => {},
      scanPurchases: async () => ({ success: true, stats: { capped: true } }),
      // The real config.js (post-Step-3) already has BACKFILL_ALARM_INTERVAL_MS;
      // REFRESH_CONFIG reads it at module-load time, so this must be the real
      // module, not the harness's hand-maintained CONFIG stub (which lacks it).
      CONFIG: require('../../modules/shared/config.js'),
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: {
          create: (name, opts) => { alarmCreatedWith = { name, opts }; },
          clear: () => {},
          get: async () => null,
        },
        tabs: { get: async () => ({}), sendMessage: async () => {} },
        runtime: { id: 'test-extension-id' },
      },
    });

    await refresh.triggerScan(3, 'periodic');

    assert(alarmCreatedWith, 'Starts the backfill alarm');
    assertEqual(alarmCreatedWith.name, 'returnwatch_backfill_scan', 'Uses the backfill alarm name');
    assertEqual(alarmCreatedWith.opts.periodInMinutes, 1, 'Fires every 1 minute (60000ms / 60000)');
  });

  it('triggerScan() stops the backfill alarm once a full-window cycle finishes uncapped', async () => {
    let alarmCleared = false;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => false,
      setBackfillComplete: async () => {},
      scanPurchases: async () => ({ success: true, stats: { capped: false } }),
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: { create: () => {}, clear: () => { alarmCleared = true; }, get: async () => null },
        tabs: { get: async () => ({}), sendMessage: async () => {} },
        runtime: { id: 'test-extension-id' },
      },
    });

    await refresh.triggerScan(60, 'gmail_load');

    assert(alarmCleared, 'Stops the backfill alarm once backfill is genuinely complete');
  });

  it('triggerScan() does not touch the backfill alarm once backfill was already complete', async () => {
    let alarmTouched = false;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => true,
      setBackfillComplete: async () => {},
      scanPurchases: async () => ({ success: true, stats: { capped: false } }),
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: {
          create: () => { alarmTouched = true; },
          clear: () => { alarmTouched = true; },
          get: async () => null,
        },
        tabs: { get: async () => ({}), sendMessage: async () => {} },
        runtime: { id: 'test-extension-id' },
      },
    });

    await refresh.triggerScan(3, 'periodic');

    assert(!alarmTouched, 'Routine post-backfill scans do not start or stop the backfill alarm');
  });

  it('initializeRefreshSystem() resumes the backfill alarm on startup when backfill is incomplete', async () => {
    const alarmCreates = [];
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => false,
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: {
          create: (name, opts) => { alarmCreates.push({ name, opts }); },
          clear: () => {},
          get: async () => null,
          onAlarm: { addListener: () => {} },
        },
        tabs: {
          query: (filter, callback) => callback([]),
          onUpdated: { addListener: () => {} },
          onActivated: { addListener: () => {} },
          onRemoved: { addListener: () => {} },
        },
        runtime: { id: 'test-extension-id' },
      },
    });

    refresh.initializeRefreshSystem();
    // initializeRefreshSystem() is sync; the resume check is a fire-and-forget
    // getBackfillComplete().then(...) — flush that microtask/macrotask queue.
    await new Promise((resolve) => setTimeout(resolve, 0));

    const backfillAlarm = alarmCreates.find((a) => a.name === 'returnwatch_backfill_scan');
    assert(backfillAlarm, 'Starts the backfill alarm on startup when backfill is incomplete');
  });

  it('initializeRefreshSystem() does not start the backfill alarm on startup when backfill is already complete', async () => {
    const alarmCreates = [];
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => true,
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: {
          create: (name, opts) => { alarmCreates.push({ name, opts }); },
          clear: () => {},
          get: async () => null,
          onAlarm: { addListener: () => {} },
        },
        tabs: {
          query: (filter, callback) => callback([]),
          onUpdated: { addListener: () => {} },
          onActivated: { addListener: () => {} },
          onRemoved: { addListener: () => {} },
        },
        runtime: { id: 'test-extension-id' },
      },
    });

    refresh.initializeRefreshSystem();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const backfillAlarm = alarmCreates.find((a) => a.name === 'returnwatch_backfill_scan');
    assert(!backfillAlarm, 'Does not start the backfill alarm when backfill is already complete');
  });
});

describe('Refresh - fail loud on scan failure', () => {
  it('sends SCAN_FAILED_NOTIFICATION to the Gmail tab when a scan throws', async () => {
    const sent = [];
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => true,
      setBackfillComplete: async () => {},
      // The scan itself fails (e.g. OAuth denied, backend down).
      scanPurchases: async () => { throw new Error('backend down'); },
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: { create: () => {}, clear: () => {}, get: async () => null, onAlarm: { addListener: () => {} } },
        tabs: {
          get: async () => ({}),
          sendMessage: async (tabId, msg) => { sent.push({ tabId, msg }); },
          // Synchronous callback so initializeRefreshSystem() sets gmailTabId
          // before we drive the scan — no scan side-effect of its own.
          query: (filter, callback) => callback([{ id: 99 }]),
          onUpdated: { addListener: () => {} },
          onActivated: { addListener: () => {} },
          onRemoved: { addListener: () => {} },
        },
        runtime: { id: 'test-extension-id' },
      },
    });

    // Register a known Gmail tab so the failure notification has a destination.
    refresh.initializeRefreshSystem();

    let threw = false;
    try {
      await refresh.triggerScan(60, 'gmail_load');
    } catch (e) {
      threw = true;
    }

    assert(threw, 'triggerScan still re-throws so callers see the failure');
    const failed = sent.filter((s) => s.msg?.type === 'SCAN_FAILED_NOTIFICATION' && s.tabId === 99);
    assert(failed.length >= 1, 'Notifies the Gmail tab so the sidebar can show an error instead of spinning forever');
    assert(failed[0].msg.error === 'backend down', 'Includes the failure reason');
  });
});
