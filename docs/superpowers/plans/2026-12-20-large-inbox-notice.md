# Large-Inbox Notice + Fast Backfill Cycle-Chaining Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Tell onboarding users the instant their inbox is too large for one scan
cycle, and make sure that acknowledgment is honest by chaining backfill scan
cycles roughly every minute (not the existing 45-minute periodic cadence)
regardless of whether the Gmail tab stays open.

**Architecture:** A new, ungated Chrome alarm (`BACKFILL_ALARM_NAME`) drives
backfill cycles independently of the existing tab-gated periodic alarm
(`extension/modules/sync/refresh.js`). The scanner broadcasts a one-time
`'sizing'` phase with the true candidate count as soon as it's known
(`extension/modules/sync/scanner.js`), relayed unchanged through the existing
message pipe (`extension/src/content.js`) to the onboarding sidebar, which
shows a ticking elapsed-time timer instead of the generic scanning animation
and no longer advances to the post-scan wizard after a merely-capped cycle
(`extension/returns-sidebar-inner.js`, `extension/returns-sidebar.css`).

**Tech Stack:** Chrome Manifest V3 extension (vanilla JS, no framework),
`chrome.alarms`/`chrome.storage`/`chrome.tabs` APIs, webpack (content script
only), the project's custom Node-based unit test harness
(`extension/tests/unit/run-unit-tests.js`, run via `npm test`).

## Global Constraints

- `onPeriodicAlarm()` and `REFRESH_CONFIG.PERIODIC_ALARM_NAME`
  (`extension/modules/sync/refresh.js`) stay exactly as they are — this plan
  is additive, not a replacement of the existing periodic-scan cadence.
- `BACKFILL_ALARM_INTERVAL_MS` is `60 * 1000` (one minute) — Chrome enforces a
  1-minute minimum on repeating alarms, and this project's
  `minimum_chrome_version: 116` (`extension/manifest.json`) already assumes
  that floor, so this is the fastest safe cadence, not an arbitrary choice.
- No new Chrome message type for the large-inbox signal — reuse the existing
  `SCAN_PROGRESS_NOTIFICATION` / `RECLAIM_SCAN_PROGRESS` message types with a
  new `phase: 'sizing'` value, alongside the existing `'processing'` phase.
- `large` is a fact derived from `CONFIG.MAX_MESSAGES_PER_SCAN_CYCLE`, not a
  time estimate — never surface a guessed duration in the UI copy.
- Out of scope (do not touch in this plan): the non-onboarding re-scan toast
  copy, the popup's own progress awareness, `chrome.notifications` for a
  backfill-complete OS notification, and any change to `onPeriodicAlarm()`'s
  existing tab-gating.
- Existing extension unit tests (`cd extension && npm test`, run from the
  worktree root) must stay green at the end of every task — this plan is
  additive to `scanPurchases()`/`triggerScan()`, not a change to their
  existing public behavior for callers that don't care about backfill.
- Full design reference: `docs/superpowers/specs/2026-12-20-large-inbox-notice-design.md`

---

### Task 1: Fast backfill cycle-chaining

**Files:**
- Modify: `extension/modules/shared/config.js`
- Modify: `extension/modules/sync/refresh.js`
- Modify: `extension/tests/unit/run-unit-tests.js`
- Modify: `extension/tests/unit/refresh.test.js`

**Interfaces:**
- Produces: `REFRESH_CONFIG.BACKFILL_ALARM_NAME`, `REFRESH_CONFIG.BACKFILL_ALARM_INTERVAL_MS`,
  `startBackfillAlarm()`, `stopBackfillAlarm()`, `onBackfillAlarm()` — all
  consumed only within `refresh.js` itself (`handleAlarm()`, `triggerScan()`,
  `initializeRefreshSystem()`). No other task depends on these directly; Task 4's
  capped-guard depends only on `result.stats.capped`, which already exists today.

- [ ] **Step 1: Write the failing tests**

`extension/tests/unit/refresh.test.js` already has a `describe('Refresh -
triggerScan backfill window override', ...)` block. Add a new block **after**
it, at the end of the file:

```js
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd extension && node tests/unit/run-unit-tests.js 2>&1 | grep -A2 "backfill alarm"`
Expected: FAIL — `refresh.onBackfillAlarm is not a function` (and similarly for
the alarm-start/stop assertions), since none of `onBackfillAlarm`,
`startBackfillAlarm`, `stopBackfillAlarm`, or the `initializeRefreshSystem()`
resume check exist yet.

- [ ] **Step 3: Add the config constant**

In `extension/modules/shared/config.js`, find:

```js
  // --- Backfill ---
  // Caps how many messages get a full body fetch + backend extraction per
  // scanPurchases() invocation, so a large backlog survives across multiple
  // scan cycles instead of one long burst.
  MAX_MESSAGES_PER_SCAN_CYCLE: 150,
```

Replace with:

```js
  // --- Backfill ---
  // Caps how many messages get a full body fetch + backend extraction per
  // scanPurchases() invocation, so a large backlog survives across multiple
  // scan cycles instead of one long burst.
  MAX_MESSAGES_PER_SCAN_CYCLE: 150,
  // How often the backfill alarm re-fires while a backfill is in progress.
  // Chrome enforces a 1-minute minimum on repeating alarms (this project's
  // minimum_chrome_version: 116 already assumes that floor), so 1 minute is
  // the fastest safe cadence, not an arbitrary choice.
  BACKFILL_ALARM_INTERVAL_MS: 60 * 1000,
```

- [ ] **Step 4: Add the shared-harness chrome.alarms.get stub**

The new `startBackfillAlarm()` (added in the next step) mirrors the existing
`startPeriodicAlarm()` pattern of checking `chrome.alarms.get(...)` before
creating. One of the *pre-existing* tests in `refresh.test.js` ("does not
mark backfill complete when the cycle was capped") exercises this new code
path (a capped cycle now starts the backfill alarm) without overriding
`chrome` itself, so it needs this method to exist on the shared default mock.

In `extension/tests/unit/run-unit-tests.js`, find:

```js
    chrome: {
      storage: { local: { get: async () => ({}), set: async () => {} } },
      alarms: { create: () => {}, clear: () => {} },
      tabs: { get: async () => ({}), sendMessage: async () => {} },
      runtime: { id: 'test-extension-id' },
    },
```

Replace with:

```js
    chrome: {
      storage: { local: { get: async () => ({}), set: async () => {} } },
      alarms: { create: () => {}, clear: () => {}, get: async () => null },
      tabs: { get: async () => ({}), sendMessage: async () => {} },
      runtime: { id: 'test-extension-id' },
    },
```

- [ ] **Step 5: Implement the backfill alarm in refresh.js**

In `extension/modules/sync/refresh.js`, find:

```js
const REFRESH_CONFIG = {
  FOCUS_THRESHOLD_MS: CONFIG.FOCUS_THRESHOLD_MS,
  STALE_THRESHOLD_MS: CONFIG.STALE_THRESHOLD_MS,
  PERIODIC_INTERVAL_MS: CONFIG.PERIODIC_INTERVAL_MS,

  // Chrome alarm name for periodic scans
  PERIODIC_ALARM_NAME: 'returnwatch_periodic_scan',
};
```

Replace with:

```js
const REFRESH_CONFIG = {
  FOCUS_THRESHOLD_MS: CONFIG.FOCUS_THRESHOLD_MS,
  STALE_THRESHOLD_MS: CONFIG.STALE_THRESHOLD_MS,
  PERIODIC_INTERVAL_MS: CONFIG.PERIODIC_INTERVAL_MS,
  BACKFILL_ALARM_INTERVAL_MS: CONFIG.BACKFILL_ALARM_INTERVAL_MS,

  // Chrome alarm name for periodic scans
  PERIODIC_ALARM_NAME: 'returnwatch_periodic_scan',

  // Chrome alarm name for backfill-chaining scans. Unlike the periodic
  // alarm, not gated on refreshState.gmailTabActive — a backfill keeps
  // progressing with Gmail closed, since the work happens in the service
  // worker regardless of tab state.
  BACKFILL_ALARM_NAME: 'returnwatch_backfill_scan',
};
```

Next, find:

```js
    if (effective_window_days === SCAN_WINDOWS.FULL && !result.stats.capped) {
      await setBackfillComplete(true);
    }
```

Replace with:

```js
    if (effective_window_days === SCAN_WINDOWS.FULL && !result.stats.capped) {
      await setBackfillComplete(true);
      stopBackfillAlarm();
    } else if (!backfillComplete) {
      await startBackfillAlarm();
    }
```

Next, find:

```js
/**
 * Start the periodic scan alarm.
 */
async function startPeriodicAlarm() {
  const existing = await chrome.alarms.get(REFRESH_CONFIG.PERIODIC_ALARM_NAME);
  if (existing) {
    console.log(REFRESH_LOG_PREFIX, 'PERIODIC_ALARM_ALREADY_EXISTS',
      `interval=${existing.periodInMinutes}min`);
    return;
  }

  chrome.alarms.create(REFRESH_CONFIG.PERIODIC_ALARM_NAME, {
    periodInMinutes: REFRESH_CONFIG.PERIODIC_INTERVAL_MS / 60000,
  });
  console.log(REFRESH_LOG_PREFIX, 'PERIODIC_ALARM_STARTED',
    `interval=${REFRESH_CONFIG.PERIODIC_INTERVAL_MS / 60000}min`);
}

/**
 * Stop the periodic scan alarm.
 */
function stopPeriodicAlarm() {
  chrome.alarms.clear(REFRESH_CONFIG.PERIODIC_ALARM_NAME);
  console.log(REFRESH_LOG_PREFIX, 'PERIODIC_ALARM_STOPPED');
}

/**
 * Handle Chrome alarm events.
 *
 * @param {chrome.alarms.Alarm} alarm
 */
function handleAlarm(alarm) {
  if (alarm.name === REFRESH_CONFIG.PERIODIC_ALARM_NAME) {
    onPeriodicAlarm().catch(error => {
      console.error(REFRESH_LOG_PREFIX, 'PERIODIC_ALARM_ERROR', error.message);
    });
  }
}
```

Replace with:

```js
/**
 * Start the periodic scan alarm.
 */
async function startPeriodicAlarm() {
  const existing = await chrome.alarms.get(REFRESH_CONFIG.PERIODIC_ALARM_NAME);
  if (existing) {
    console.log(REFRESH_LOG_PREFIX, 'PERIODIC_ALARM_ALREADY_EXISTS',
      `interval=${existing.periodInMinutes}min`);
    return;
  }

  chrome.alarms.create(REFRESH_CONFIG.PERIODIC_ALARM_NAME, {
    periodInMinutes: REFRESH_CONFIG.PERIODIC_INTERVAL_MS / 60000,
  });
  console.log(REFRESH_LOG_PREFIX, 'PERIODIC_ALARM_STARTED',
    `interval=${REFRESH_CONFIG.PERIODIC_INTERVAL_MS / 60000}min`);
}

/**
 * Stop the periodic scan alarm.
 */
function stopPeriodicAlarm() {
  chrome.alarms.clear(REFRESH_CONFIG.PERIODIC_ALARM_NAME);
  console.log(REFRESH_LOG_PREFIX, 'PERIODIC_ALARM_STOPPED');
}

/**
 * Start the backfill-chaining alarm. Idempotent — a no-op if it already
 * exists, same as startPeriodicAlarm().
 */
async function startBackfillAlarm() {
  const existing = await chrome.alarms.get(REFRESH_CONFIG.BACKFILL_ALARM_NAME);
  if (existing) {
    console.log(REFRESH_LOG_PREFIX, 'BACKFILL_ALARM_ALREADY_EXISTS',
      `interval=${existing.periodInMinutes}min`);
    return;
  }

  chrome.alarms.create(REFRESH_CONFIG.BACKFILL_ALARM_NAME, {
    periodInMinutes: REFRESH_CONFIG.BACKFILL_ALARM_INTERVAL_MS / 60000,
  });
  console.log(REFRESH_LOG_PREFIX, 'BACKFILL_ALARM_STARTED',
    `interval=${REFRESH_CONFIG.BACKFILL_ALARM_INTERVAL_MS / 60000}min`);
}

/**
 * Stop the backfill-chaining alarm.
 */
function stopBackfillAlarm() {
  chrome.alarms.clear(REFRESH_CONFIG.BACKFILL_ALARM_NAME);
  console.log(REFRESH_LOG_PREFIX, 'BACKFILL_ALARM_STOPPED');
}

/**
 * Handle the backfill-chaining alarm. Unlike onPeriodicAlarm(), not gated on
 * gmailTabActive/shouldScan() — it exists specifically to keep making
 * progress while Gmail is closed.
 *
 * @returns {Promise<ScanResult|null>}
 */
async function onBackfillAlarm() {
  console.log(REFRESH_LOG_PREFIX, 'ON_BACKFILL');
  if (await getBackfillComplete()) {
    stopBackfillAlarm();
    return null;
  }
  return triggerScan(SCAN_WINDOWS.FULL, 'backfill');
}

/**
 * Handle Chrome alarm events.
 *
 * @param {chrome.alarms.Alarm} alarm
 */
function handleAlarm(alarm) {
  if (alarm.name === REFRESH_CONFIG.PERIODIC_ALARM_NAME) {
    onPeriodicAlarm().catch(error => {
      console.error(REFRESH_LOG_PREFIX, 'PERIODIC_ALARM_ERROR', error.message);
    });
  } else if (alarm.name === REFRESH_CONFIG.BACKFILL_ALARM_NAME) {
    onBackfillAlarm().catch(error => {
      console.error(REFRESH_LOG_PREFIX, 'BACKFILL_ALARM_ERROR', error.message);
    });
  }
}
```

Finally, find:

```js
  // Enable periodic background scanning (every 45 minutes)
  chrome.alarms.onAlarm.addListener(handleAlarm);
  startPeriodicAlarm();

  console.log(REFRESH_LOG_PREFIX, 'INITIALIZED');
}
```

Replace with:

```js
  // Enable periodic background scanning (every 45 minutes)
  chrome.alarms.onAlarm.addListener(handleAlarm);
  startPeriodicAlarm();

  // Resume a half-finished backfill after a service-worker restart.
  // chrome.storage and chrome.alarms both persist across restarts, but the
  // in-memory refreshState doesn't — without this check, a backfill that
  // was still incomplete when the worker last stopped would silently stall
  // until the next tab-driven trigger happened to run.
  getBackfillComplete().then((complete) => {
    if (!complete) {
      startBackfillAlarm();
    }
  });

  console.log(REFRESH_LOG_PREFIX, 'INITIALIZED');
}
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `cd extension && npm test 2>&1 | tail -40`
Expected: PASS — all new "Refresh - backfill alarm" tests green, and the
pre-existing "Refresh - triggerScan backfill window override" tests still
green (in particular "does not mark backfill complete when the cycle was
capped", which now also exercises `startBackfillAlarm()`).

- [ ] **Step 7: Commit**

```bash
git add extension/modules/shared/config.js extension/modules/sync/refresh.js \
  extension/tests/unit/run-unit-tests.js extension/tests/unit/refresh.test.js
git commit -m "feat: chain backfill scan cycles every minute instead of the 45-minute periodic alarm

Adds a second, ungated Chrome alarm (BACKFILL_ALARM_NAME) that keeps a
multi-cycle backfill progressing in the service worker regardless of
whether the Gmail tab is open. Starts when a cycle comes back capped,
stops when backfill genuinely completes, and resumes on service-worker
restart if backfill was still incomplete. The existing 45-minute
onPeriodicAlarm()/PERIODIC_ALARM_NAME is untouched."
```

---

### Task 2: Large-inbox detection broadcast

**Files:**
- Modify: `extension/modules/sync/scanner.js`
- Modify: `extension/tests/unit/scanner.test.js`

**Interfaces:**
- Consumes: `broadcastScanProgress()` (already exists, `scanner.js:20-28`).
- Produces: a `SCAN_PROGRESS_NOTIFICATION` broadcast with `phase: 'sizing'`,
  `total`, and `large` fields — consumed by Task 3 (`content.js`'s relay).

- [ ] **Step 1: Write the failing tests**

`extension/tests/unit/scanner.test.js` already has a
`describe('Scanner - scanPurchases per-cycle cap', ...)` block. Add a new
block **after** it:

```js
describe('Scanner - large-inbox sizing broadcast', () => {
  it('broadcasts a sizing phase with large=true when candidates exceed the per-cycle cap', async () => {
    const messageIds = Array.from({ length: 5 }, (_, i) => `msg-${i}`);
    const behaviors = {};
    for (const id of messageIds) behaviors[id] = { metadataOk: true, fullOk: true };
    const fetchMock = makeScanFetchMock({ messageIds, behaviors });

    const broadcasts = [];
    const sc = loadModuleFunctions('modules/sync/scanner.js', {
      fetch: fetchMock,
      getAuthToken: async () => 'fake-token',
      processEmailBatch: async () => ({ success: true, cards: [], stats: { cards_created: 0 } }),
      CONFIG: { ...require('../../modules/shared/config.js'), MAX_MESSAGES_PER_SCAN_CYCLE: 2, API_REQUEST_DELAY_MS: 0 },
      refreshState: { gmailTabId: 'test-tab' },
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: { create: () => {}, clear: () => {}, get: async () => null },
        tabs: {
          get: async () => ({}),
          sendMessage: async (tabId, message) => { broadcasts.push(message); },
        },
        runtime: { id: 'test-extension-id' },
      },
    });

    await sc.scanPurchases({ window_days: 60, incremental: false });

    const sizing = broadcasts.find((m) => m.phase === 'sizing');
    assert(sizing, 'A sizing-phase broadcast was sent');
    assertEqual(sizing.total, 5, 'Reports the true candidate count');
    assertEqual(sizing.large, true, 'Flags large when total exceeds the per-cycle cap');
  });

  it('broadcasts large=false when candidates fit within the per-cycle cap', async () => {
    const messageIds = ['msg-a'];
    const behaviors = { 'msg-a': { metadataOk: true, fullOk: true } };
    const fetchMock = makeScanFetchMock({ messageIds, behaviors });

    const broadcasts = [];
    const sc = loadModuleFunctions('modules/sync/scanner.js', {
      fetch: fetchMock,
      getAuthToken: async () => 'fake-token',
      processEmailBatch: async () => ({ success: true, cards: [], stats: { cards_created: 0 } }),
      refreshState: { gmailTabId: 'test-tab' },
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: { create: () => {}, clear: () => {}, get: async () => null },
        tabs: {
          get: async () => ({}),
          sendMessage: async (tabId, message) => { broadcasts.push(message); },
        },
        runtime: { id: 'test-extension-id' },
      },
    });

    await sc.scanPurchases({ window_days: 60, incremental: false });

    const sizing = broadcasts.find((m) => m.phase === 'sizing');
    assert(sizing, 'A sizing-phase broadcast was sent');
    assertEqual(sizing.large, false, 'Does not flag large when total fits the default per-cycle cap (150)');
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd extension && node tests/unit/run-unit-tests.js 2>&1 | grep -A3 "sizing broadcast"`
Expected: FAIL — no `'sizing'`-phase broadcast is ever sent yet, so
`broadcasts.find((m) => m.phase === 'sizing')` is `undefined` and the
`assert(sizing, ...)` lines fail.

- [ ] **Step 3: Implement the sizing broadcast**

In `extension/modules/sync/scanner.js`, find:

```js
  console.log(SCANNER_LOG_PREFIX, 'TOTAL_UNIQUE', allMessageIds.size, 'messages');

  const stats = {
```

Replace with:

```js
  console.log(SCANNER_LOG_PREFIX, 'TOTAL_UNIQUE', allMessageIds.size, 'messages');

  // 'large' is a fact (candidate count vs. the per-cycle cap), not a time
  // estimate — broadcast once, before any of the expensive per-email work
  // below begins, so onboarding can show an honest notice immediately.
  broadcastScanProgress({
    phase: 'sizing',
    total: allMessageIds.size,
    large: allMessageIds.size > CONFIG.MAX_MESSAGES_PER_SCAN_CYCLE,
  });

  const stats = {
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd extension && npm test 2>&1 | tail -40`
Expected: PASS — both new "Scanner - large-inbox sizing broadcast" tests
green, and every pre-existing scanner test still green (the new broadcast
call is a no-op in any test that doesn't override `refreshState`, exactly
like the pre-existing `'processing'`-phase broadcast a few lines below it).

- [ ] **Step 5: Commit**

```bash
git add extension/modules/sync/scanner.js extension/tests/unit/scanner.test.js
git commit -m "feat: broadcast a sizing phase with the true candidate count before per-email work begins

Lets onboarding tell the user immediately when an inbox has more
purchase candidates than fit in one scan cycle — a fact derived from
CONFIG.MAX_MESSAGES_PER_SCAN_CYCLE, not a guessed duration. Reuses the
existing SCAN_PROGRESS_NOTIFICATION message type with a new 'sizing'
phase value; no new message type needed."
```

---

### Task 3: Relay the sizing fields through content.js

**Files:**
- Modify: `extension/src/content.js`

**Interfaces:**
- Consumes: `total`/`large` fields on `SCAN_PROGRESS_NOTIFICATION` (Task 2).
- Produces: `total`/`large` fields on the relayed `RECLAIM_SCAN_PROGRESS`
  message — consumed by Task 4 (`returns-sidebar-inner.js`).

There is no automated test harness for `content.js` today (it's a content
script that references `window` at module load time — see `extension/tests/`
for the full list of existing suites, none of which cover `content.js`). This
task is verified by a syntax check and the project's real webpack build,
mirroring how `content.js` changes are already validated without unit tests.

- [ ] **Step 1: Implement the relay**

In `extension/src/content.js`, find:

```js
    if (message.type === 'SCAN_PROGRESS_NOTIFICATION') {
      sidebarController.postToSidebar({
        type: 'RECLAIM_SCAN_PROGRESS',
        phase: message.phase,
        checked: message.checked,
        processed: message.processed,
        pending: message.pending,
        found: message.found,
      });
    }
```

Replace with:

```js
    if (message.type === 'SCAN_PROGRESS_NOTIFICATION') {
      sidebarController.postToSidebar({
        type: 'RECLAIM_SCAN_PROGRESS',
        phase: message.phase,
        checked: message.checked,
        processed: message.processed,
        pending: message.pending,
        found: message.found,
        total: message.total,
        large: message.large,
      });
    }
```

- [ ] **Step 2: Verify with a syntax check and the real build**

Run: `cd extension && node --check src/content.js && npm run build`
Expected: both commands exit 0 — `node --check` confirms there's no syntax
error, and `npm run build` confirms webpack still bundles `content.js`
cleanly (this is the one file in this plan that's actually part of the
webpack entry point, per `extension/webpack.config.js`).

- [ ] **Step 3: Run the full unit suite to confirm no regression**

Run: `cd extension && npm test 2>&1 | tail -10`
Expected: PASS — this change has no automated coverage of its own, but must
not break anything else (it doesn't touch any function other suites import).

- [ ] **Step 4: Commit**

```bash
git add extension/src/content.js
git commit -m "feat: relay sizing-phase fields (total, large) from background to sidebar

Two added fields on the existing RECLAIM_SCAN_PROGRESS relay — no new
message type. handleBackgroundScanMessage() already explicitly
whitelists which fields pass through; this just extends that list."
```

---

### Task 4: Onboarding UI — large-inbox timer + capped-advancement fix

**Files:**
- Modify: `extension/returns-sidebar-inner.js`
- Modify: `extension/returns-sidebar.css`

**Interfaces:**
- Consumes: `phase`/`total`/`large` fields on `RECLAIM_SCAN_PROGRESS` (Task 3);
  `event.data.result.stats.capped` on `RECLAIM_SCAN_COMPLETE` (already flows
  through today, no plumbing change needed).
- Produces: `showLargeInboxNotice()`, `stopLargeInboxNotice()` — used only
  within this file.

There is no automated test harness for `returns-sidebar-inner.js` today (it's
plain DOM manipulation with no DOM test library in this repo). This task is
verified by a syntax check plus a manual end-to-end pass in Final
Verification, mirroring the design spec's own testing guidance.

- [ ] **Step 1: Add the large-inbox timer functions**

In `extension/returns-sidebar-inner.js`, find:

```js
  // Rotate subtitle every 6 seconds
  if (_scanSubtitleTimer) clearInterval(_scanSubtitleTimer);
  _scanSubtitleTimer = setInterval(() => {
    _scanSubtitleIndex = (_scanSubtitleIndex + 1) % SCAN_SUBTITLES.length;
    const el = document.getElementById('scan-subtitle');
    if (el) {
      el.style.opacity = '0';
      setTimeout(() => {
        el.textContent = SCAN_SUBTITLES[_scanSubtitleIndex];
        el.style.opacity = '1';
      }, 300);
    } else {
      clearInterval(_scanSubtitleTimer);
    }
  }, 6000);
}

// ----- Wizard -----
```

Replace with:

```js
  // Rotate subtitle every 6 seconds
  if (_scanSubtitleTimer) clearInterval(_scanSubtitleTimer);
  _scanSubtitleTimer = setInterval(() => {
    _scanSubtitleIndex = (_scanSubtitleIndex + 1) % SCAN_SUBTITLES.length;
    const el = document.getElementById('scan-subtitle');
    if (el) {
      el.style.opacity = '0';
      setTimeout(() => {
        el.textContent = SCAN_SUBTITLES[_scanSubtitleIndex];
        el.style.opacity = '1';
      }, 300);
    } else {
      clearInterval(_scanSubtitleTimer);
    }
  }, 6000);
}

let _largeInboxTimerInterval = null;
let _largeInboxElapsedSeconds = 0;

/**
 * Replace the onboarding scan animation with a ticking elapsed-time timer,
 * shown only when the scanner has told us (via the 'sizing' phase) that this
 * inbox has more candidates than fit in one scan cycle. The timer only
 * starts once this is called — right after the 'sizing' broadcast, before
 * the slow per-email work begins — and backfill cycles now chain within
 * about a minute of each other (not up to 45 minutes), so the elapsed time
 * shown here reads as genuine scanning time, not inflated by idle gaps.
 */
function showLargeInboxNotice() {
  if (_largeInboxTimerInterval) return; // already showing

  if (_scanSubtitleTimer) {
    clearInterval(_scanSubtitleTimer);
    _scanSubtitleTimer = null;
  }

  listView.innerHTML = `
    <div class="onboarding-scan onboarding-scan-large">
      <div class="onboarding-scan-timer" id="large-inbox-timer">00:00</div>
      <div class="onboarding-scan-subtitle">Wow, you have a large inbox — this is going to take a minute or two</div>
    </div>
  `;
  refreshStatus.textContent = '';

  _largeInboxElapsedSeconds = 0;
  _largeInboxTimerInterval = setInterval(() => {
    _largeInboxElapsedSeconds += 1;
    const el = document.getElementById('large-inbox-timer');
    if (!el) {
      clearInterval(_largeInboxTimerInterval);
      _largeInboxTimerInterval = null;
      return;
    }
    const m = String(Math.floor(_largeInboxElapsedSeconds / 60)).padStart(2, '0');
    const s = String(_largeInboxElapsedSeconds % 60).padStart(2, '0');
    el.textContent = `${m}:${s}`;
  }, 1000);
}

/**
 * Stop the large-inbox timer. Safe to call even if it was never started.
 */
function stopLargeInboxNotice() {
  if (_largeInboxTimerInterval) {
    clearInterval(_largeInboxTimerInterval);
    _largeInboxTimerInterval = null;
  }
}

// ----- Wizard -----
```

- [ ] **Step 2: Handle the 'sizing' phase and fix premature onboarding advancement**

In `extension/returns-sidebar-inner.js`, find:

```js
  // Handle scan progress updates
  if (event.data?.type === 'RECLAIM_SCAN_PROGRESS') {
    // During onboarding, suppress the bottom status bar — the scanning animation is enough
    if (!ReclaimSidebar.state.onboardingCompleted) return;

    const { checked, processed, found, pending } = event.data;
```

Replace with:

```js
  // Handle scan progress updates
  if (event.data?.type === 'RECLAIM_SCAN_PROGRESS') {
    if (event.data.phase === 'sizing') {
      const stillOnboardingScan =
        !ReclaimSidebar.state.onboardingCompleted && !ReclaimSidebar.state.hasCompletedFirstScan;
      if (stillOnboardingScan && event.data.large) {
        showLargeInboxNotice();
      }
      return;
    }

    // During onboarding, suppress the bottom status bar — the scanning animation is enough
    if (!ReclaimSidebar.state.onboardingCompleted) return;

    const { checked, processed, found, pending } = event.data;
```

Next, find:

```js
  // Handle scan complete notification
  if (event.data?.type === 'RECLAIM_SCAN_COMPLETE') {
    console.log('Reclaim Returns: Scan complete', event.data);
    ReclaimSidebar.state.hasCompletedFirstScan = true;
    refreshBtn.classList.remove('scanning');
    refreshStatus.textContent = '';
    // Stop rotating subtitle timer
    if (_scanSubtitleTimer) { clearInterval(_scanSubtitleTimer); _scanSubtitleTimer = null; }

    // Check if this is the first scan during onboarding
    const isOnboarding = !ReclaimSidebar.state.onboardingCompleted;

    if (!isOnboarding) {
      // Defer toast until orders data arrives so we can include expiring count
      ReclaimSidebar.state.pendingScanToast = {
        newCount: event.data.new_orders || 0,
        processedCount: event.data.processed || 0,
      };
    }

    // Refresh the returns list
    // Guard in renderListView passes because hasCompletedFirstScan is now true
    fetchReturns();

    // After scan, start wizard (delayed to let list render via RECLAIM_ORDERS_DATA)
    if (isOnboarding) {
      setTimeout(() => {
        startWizard();
      }, 800);
    }
  }
```

Replace with:

```js
  // Handle scan complete notification
  if (event.data?.type === 'RECLAIM_SCAN_COMPLETE') {
    console.log('Reclaim Returns: Scan complete', event.data);

    // Check if this is the first scan during onboarding. Matches the
    // 'sizing'-phase check above: both onboardingCompleted and
    // hasCompletedFirstScan must still be false.
    const isOnboarding = !ReclaimSidebar.state.onboardingCompleted && !ReclaimSidebar.state.hasCompletedFirstScan;
    const capped = event.data.result?.stats?.capped === true;

    if (isOnboarding && capped) {
      // More cycles remain — the backfill alarm will trigger the next one
      // shortly. Keep the scanning view (and the large-inbox timer, if
      // showing) up; don't advance to the wizard yet.
      return;
    }

    ReclaimSidebar.state.hasCompletedFirstScan = true;
    refreshBtn.classList.remove('scanning');
    refreshStatus.textContent = '';
    // Stop rotating subtitle timer
    if (_scanSubtitleTimer) { clearInterval(_scanSubtitleTimer); _scanSubtitleTimer = null; }
    stopLargeInboxNotice();

    if (!isOnboarding) {
      // Defer toast until orders data arrives so we can include expiring count
      ReclaimSidebar.state.pendingScanToast = {
        newCount: event.data.new_orders || 0,
        processedCount: event.data.processed || 0,
      };
    }

    // Refresh the returns list
    // Guard in renderListView passes because hasCompletedFirstScan is now true
    fetchReturns();

    // After scan, start wizard (delayed to let list render via RECLAIM_ORDERS_DATA)
    if (isOnboarding) {
      setTimeout(() => {
        startWizard();
      }, 800);
    }
  }
```

This early return is safe: `event.data.type` is singular per message, so
skipping the rest of this specific `if` block's body never skips handling
for a *different* message type (those are separate top-level `if` checks on
the same listener, not `else if` branches of this one).

- [ ] **Step 3: Add the CSS**

In `extension/returns-sidebar.css`, find:

```css
    .onboarding-scan-stats {
      font-size: 13px;
      color: var(--rc-text-tertiary);
      font-variant-numeric: tabular-nums;
      min-height: 20px;
    }
```

Replace with:

```css
    .onboarding-scan-stats {
      font-size: 13px;
      color: var(--rc-text-tertiary);
      font-variant-numeric: tabular-nums;
      min-height: 20px;
    }

    .onboarding-scan-large {
      /* No icon/title in this variant, so a touch more vertical padding
         keeps the view from feeling sparse. */
      padding: 56px 24px;
    }

    .onboarding-scan-timer {
      font-size: 40px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: var(--rc-accent-primary);
      margin-bottom: 12px;
    }
```

- [ ] **Step 4: Verify with a syntax check**

Run: `cd extension && node --check returns-sidebar-inner.js`
Expected: exits 0 — confirms no syntax error. (This file isn't part of the
webpack entry point — see `extension/webpack.config.js` — so `npm run build`
doesn't exercise it; `node --check` is the available mechanical check.)

- [ ] **Step 5: Run the full unit suite to confirm no regression**

Run: `cd extension && npm test 2>&1 | tail -10`
Expected: PASS — this change has no automated coverage of its own, but must
not break anything else (it doesn't touch any function other suites import).

- [ ] **Step 6: Commit**

```bash
git add extension/returns-sidebar-inner.js extension/returns-sidebar.css
git commit -m "feat: show a large-inbox timer during onboarding and stop advancing past capped cycles

showLargeInboxNotice() replaces the generic scanning animation with a
ticking elapsed-time timer when the scanner reports more candidates
than fit in one cycle. RECLAIM_SCAN_COMPLETE no longer advances the
onboarding wizard after a merely-capped cycle — it now waits for a
genuinely-uncapped completion, matching the backfill-alarm chaining
from the earlier commit in this branch."
```

---

## Final Verification

- [ ] Run the full extension unit suite one more time:
  `cd extension && npm test 2>&1 | tail -15` — expect every test green,
  including all new ones from Tasks 1–2.
- [ ] Run `cd extension && npm run build` to confirm the real webpack bundle
  (content script) still builds cleanly end-to-end.
- [ ] Manually verify the full flow against a real inbox, per the design
  spec's testing guidance: temporarily lower `MAX_MESSAGES_PER_SCAN_CYCLE` in
  a local build (`extension/modules/shared/config.js`) to force a multi-cycle
  backfill against a modest-sized real inbox (e.g. set it to `5`), load the
  unpacked extension (`chrome://extensions` → Developer mode → Load unpacked
  → `extension/`), and sign in fresh (or clear `chrome.storage.local` via the
  extension's service-worker console) to trigger onboarding. Confirm:
  - The large-inbox timer appears almost immediately (not after a long
    wait) once the candidate count is known.
  - The timer keeps ticking across at least two scan cycles without
    resetting or freezing — it should not pause for anywhere near 45 minutes
    between cycles.
  - A `returnwatch_backfill_scan` alarm appears in
    `chrome.alarms.getAll()` (run in the service worker's console, inspectable
    via `chrome://extensions` → Reclaim → "service worker" link) and fires
    roughly every minute while backfill is incomplete.
  - The timer and onboarding scan view disappear, and the post-scan wizard
    starts, only once a genuinely-uncapped final cycle completes — not after
    the first capped cycle.
  - `chrome.alarms.getAll()` no longer lists `returnwatch_backfill_scan`
    once backfill completes.
  - Revert `MAX_MESSAGES_PER_SCAN_CYCLE` back to `150` afterward.
