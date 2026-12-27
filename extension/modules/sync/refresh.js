/**
 * Refresh & Sync Trigger Logic
 *
 * Manages when to scan for new purchase emails:
 *
 * Triggers:
 * - on_gmail_load: When Gmail tab loads, if >6h since last scan
 * - on_tab_focus: When Gmail tab focused, if >10min since last scan
 * - periodic: Every 45min while Gmail is active
 * - manual_refresh: User clicks refresh button
 *
 * Window sizes:
 * - Full scan: 60 days (on_gmail_load, first scan; also used while a backfill is in progress)
 * - Focus scan: 7 days (on_tab_focus)
 * - Periodic scan: 3 days (periodic)
 * - Manual scan: 30 days (manual_refresh)
 */

const REFRESH_LOG_PREFIX = '[ReturnWatch:Refresh]';

// ============================================================
// CONSTANTS
// ============================================================

/**
 * Refresh timing configuration (in milliseconds).
 */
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

/**
 * Scan window sizes (in days).
 */
const SCAN_WINDOWS = {
  FULL: CONFIG.SCAN_WINDOW_FULL,
  FOCUS: CONFIG.SCAN_WINDOW_FOCUS,
  PERIODIC: CONFIG.SCAN_WINDOW_PERIODIC,
  MANUAL: CONFIG.SCAN_WINDOW_MANUAL,
};

// ============================================================
// STATE MANAGEMENT
// ============================================================

/**
 * In-memory state for refresh logic.
 */
const refreshState = {
  // Is a scan currently running?
  scanInProgress: false,

  // Last scan start time (epoch ms)
  lastScanStart: 0,

  // Last scan end time (epoch ms)
  lastScanEnd: 0,

  // Is Gmail tab active?
  gmailTabActive: false,

  // Gmail tab ID (if known)
  gmailTabId: null,
};

/**
 * Check if enough time has passed since last scan.
 *
 * @param {number} thresholdMs - Minimum time between scans
 * @returns {boolean}
 */
function shouldScan(thresholdMs) {
  if (refreshState.scanInProgress) {
    return false;
  }

  const timeSinceLastScan = Date.now() - refreshState.lastScanEnd;
  return timeSinceLastScan >= thresholdMs;
}

/**
 * Check if last scan is stale (needs full refresh).
 *
 * @returns {boolean}
 */
function isLastScanStale() {
  if (refreshState.lastScanEnd === 0) {
    return true; // Never scanned
  }

  const timeSinceLastScan = Date.now() - refreshState.lastScanEnd;
  return timeSinceLastScan >= REFRESH_CONFIG.STALE_THRESHOLD_MS;
}

// ============================================================
// SCAN TRIGGERS
// ============================================================

/**
 * Trigger a scan with the specified window.
 *
 * @param {number} window_days - Days to scan back
 * @param {string} trigger - What triggered this scan
 * @returns {Promise<ScanResult|null>}
 */
async function triggerScan(window_days, trigger) {
  // Wait for any pending pipeline reset (e.g., extension reload clears stale data)
  if (typeof pipelineResetComplete !== 'undefined') {
    await pipelineResetComplete;
  }

  if (refreshState.scanInProgress) {
    console.log(REFRESH_LOG_PREFIX, 'SCAN_SKIPPED', 'already in progress');
    return null;
  }

  // The backend can't check email right now (daily limit reached, or an
  // outage). Automatic scans wait. A manual refresh goes through, because the
  // user asked for it and gets told why nothing new shows up.
  const pausedUntil = await getScanPausedUntil();
  if (trigger !== 'manual' && Date.now() < pausedUntil) {
    console.log(REFRESH_LOG_PREFIX, 'SCAN_SKIPPED', trigger,
      'paused until', new Date(pausedUntil).toISOString());
    return null;
  }

  // Until the initial full-history backfill reaches the end of its window
  // uncapped, every trigger — regardless of its normal window — keeps
  // making backfill progress. Otherwise a capped backfill could get
  // stranded by the next trigger happening to be a small-window one
  // (e.g. the 3-day periodic alarm), which would never look far enough
  // back to finish it.
  const backfillComplete = await getBackfillComplete();
  const effective_window_days = backfillComplete ? window_days : SCAN_WINDOWS.FULL;

  refreshState.scanInProgress = true;
  refreshState.lastScanStart = Date.now();
  const startedAt = refreshState.lastScanStart;
  await recordScanStart({ at: startedAt, trigger, window_days: effective_window_days });

  console.log(REFRESH_LOG_PREFIX, 'SCAN_TRIGGER', trigger, `window=${effective_window_days}d`);

  try {
    const result = await scanPurchases({
      window_days: effective_window_days,
      incremental: true, // Always incremental — processed email IDs prevent duplicate work
      skipPersistence: true, // Don't save to backend DB — sidebar reads from IndexedDB
    });

    if (result.stats.capped) {
      // Any capped result means there's more backlog to work through,
      // regardless of what the stale backfillComplete flag said coming in
      // (e.g. it may have been set true by an earlier scan that completed
      // uncapped before the backlog grew past the per-cycle limit again).
      // Re-engage backfill mode so subsequent triggers are forced to the
      // full window and the fast chaining alarm keeps making progress.
      await setBackfillComplete(false);
      await startBackfillAlarm();
    } else if (effective_window_days === SCAN_WINDOWS.FULL) {
      await setBackfillComplete(true);
      stopBackfillAlarm();
    }

    refreshState.lastScanEnd = Date.now();
    console.log(REFRESH_LOG_PREFIX, 'SCAN_SUCCESS', trigger, result.stats);
    await recordScanEnd(startedAt, { result });

    // Notify Gmail tab so sidebar can refresh (auto-scans are otherwise invisible to UI)
    if (refreshState.gmailTabId) {
      chrome.tabs.sendMessage(refreshState.gmailTabId, {
        type: 'SCAN_COMPLETE_NOTIFICATION',
        stats: result.stats,
        trigger,
      }).catch(() => {}); // Tab may not exist anymore
    }

    return result;

  } catch (error) {
    console.error(REFRESH_LOG_PREFIX, 'SCAN_FAILED', trigger, error.message);
    await recordScanEnd(startedAt, { error });

    // Tell the Gmail tab the scan failed so the sidebar can clear its scanning
    // animation and show a real error + retry, instead of being stuck on an
    // indefinite spinner. Without this, an automatic first scan that throws
    // (OAuth denied, backend down) sends NO notification at all — the catch at
    // the onGmailLoad()/handleAlarm() call sites only logs — so the onboarding
    // spinner, cleared only by SCAN_COMPLETE, would spin forever.
    if (refreshState.gmailTabId) {
      chrome.tabs.sendMessage(refreshState.gmailTabId, {
        type: 'SCAN_FAILED_NOTIFICATION',
        error: error.message,
        trigger,
      }).catch(() => {}); // Tab may not exist anymore
    }
    throw error;

  } finally {
    refreshState.scanInProgress = false;
  }
}

/**
 * Check every email in the full window again, for example after an update.
 * Orders are kept.
 *
 * @returns {Promise<void>}
 */
async function checkAllEmailsAgain() {
  await resetScanState();
  // Read from storage at startup, before the reset. Left as it was, it would
  // make the next triggers skip their scan as "too soon".
  refreshState.lastScanEnd = 0;
  // Gmail may already be open, in which case no trigger is on its way.
  await startBackfillAlarm();
}

/**
 * Handle Gmail tab load event.
 * Triggers full scan if >6h since last scan or first scan.
 *
 * @returns {Promise<ScanResult|null>}
 */
async function onGmailLoad() {
  console.log(REFRESH_LOG_PREFIX, 'ON_GMAIL_LOAD');

  // Check if scan is stale
  if (!isLastScanStale()) {
    console.log(REFRESH_LOG_PREFIX, 'SKIP', 'scan not stale');
    return null;
  }

  return triggerScan(SCAN_WINDOWS.FULL, 'gmail_load');
}

/**
 * Handle Gmail tab focus event.
 * Triggers scan if >10min since last scan.
 *
 * @returns {Promise<ScanResult|null>}
 */
async function onTabFocus() {
  console.log(REFRESH_LOG_PREFIX, 'ON_TAB_FOCUS');

  if (!shouldScan(REFRESH_CONFIG.FOCUS_THRESHOLD_MS)) {
    console.log(REFRESH_LOG_PREFIX, 'SKIP', 'too soon since last scan');
    return null;
  }

  return triggerScan(SCAN_WINDOWS.FOCUS, 'tab_focus');
}

/**
 * Handle periodic scan alarm.
 *
 * @returns {Promise<ScanResult|null>}
 */
async function onPeriodicAlarm() {
  console.log(REFRESH_LOG_PREFIX, 'ON_PERIODIC');

  // Only scan if Gmail is active
  if (!refreshState.gmailTabActive) {
    console.log(REFRESH_LOG_PREFIX, 'SKIP', 'Gmail not active');
    return null;
  }

  if (!shouldScan(REFRESH_CONFIG.FOCUS_THRESHOLD_MS)) {
    console.log(REFRESH_LOG_PREFIX, 'SKIP', 'too soon since last scan');
    return null;
  }

  return triggerScan(SCAN_WINDOWS.PERIODIC, 'periodic');
}

/**
 * Handle manual refresh request from user.
 *
 * @returns {Promise<ScanResult|{success: false, in_progress: true, error: string}>}
 */
async function onManualRefresh() {
  console.log(REFRESH_LOG_PREFIX, 'ON_MANUAL_REFRESH');

  // Always honor manual refresh (don't check timing)
  if (refreshState.scanInProgress) {
    return { success: false, in_progress: true, error: 'Scan already in progress' };
  }

  return triggerScan(SCAN_WINDOWS.MANUAL, 'manual');
}

// ============================================================
// CHROME ALARM MANAGEMENT
// ============================================================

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
 * exists, same as startPeriodicAlarm(). While scans are paused, the alarm is
 * (re)set to first fire when the pause ends.
 */
async function startBackfillAlarm() {
  const pausedUntil = await getScanPausedUntil();
  const isPaused = Date.now() < pausedUntil;
  const existing = await chrome.alarms.get(REFRESH_CONFIG.BACKFILL_ALARM_NAME);
  // Set during a pause that ended early, the alarm can still be hours away.
  const isTooLate =
    existing?.scheduledTime > Date.now() + REFRESH_CONFIG.BACKFILL_ALARM_INTERVAL_MS;
  if (existing && !isPaused && !isTooLate) {
    console.log(REFRESH_LOG_PREFIX, 'BACKFILL_ALARM_ALREADY_EXISTS',
      `interval=${existing.periodInMinutes}min`);
    return;
  }

  chrome.alarms.create(REFRESH_CONFIG.BACKFILL_ALARM_NAME, {
    periodInMinutes: REFRESH_CONFIG.BACKFILL_ALARM_INTERVAL_MS / 60000,
    ...(isPaused && { when: pausedUntil }),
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

// ============================================================
// TAB TRACKING
// ============================================================

/**
 * Check if a URL is Gmail.
 *
 * @param {string} url
 * @returns {boolean}
 */
function isGmailUrl(url) {
  if (!url) return false;
  return url.startsWith('https://mail.google.com/');
}

/**
 * Handle tab activation (focus).
 *
 * @param {Object} activeInfo - Chrome tab activation info
 */
async function handleTabActivated(activeInfo) {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);

    if (isGmailUrl(tab.url)) {
      refreshState.gmailTabActive = true;
      refreshState.gmailTabId = tab.id;

      // Trigger focus scan
      onTabFocus().catch(error => {
        console.error(REFRESH_LOG_PREFIX, 'TAB_FOCUS_ERROR', error.message);
      });
    } else {
      refreshState.gmailTabActive = false;
    }
  } catch (error) {
    // Tab might not exist
    console.warn(REFRESH_LOG_PREFIX, 'TAB_GET_ERROR', error.message);
  }
}

/**
 * Handle tab update (URL change).
 *
 * @param {number} tabId
 * @param {Object} changeInfo
 * @param {Object} tab
 */
function handleTabUpdated(tabId, changeInfo, tab) {
  if (changeInfo.status === 'complete' && isGmailUrl(tab.url)) {
    refreshState.gmailTabActive = true;
    refreshState.gmailTabId = tabId;

    // Gmail just loaded
    onGmailLoad().catch(error => {
      console.error(REFRESH_LOG_PREFIX, 'GMAIL_LOAD_ERROR', error.message);
    });
  }
}

/**
 * Handle tab removal.
 *
 * @param {number} tabId
 */
function handleTabRemoved(tabId) {
  if (tabId === refreshState.gmailTabId) {
    refreshState.gmailTabActive = false;
    refreshState.gmailTabId = null;
  }
}

// ============================================================
// INITIALIZATION
// ============================================================

/**
 * Initialize refresh system.
 * Sets up listeners and starts periodic alarm.
 */
function initializeRefreshSystem() {
  console.log(REFRESH_LOG_PREFIX, 'INITIALIZING');

  // Scan on Gmail page load
  chrome.tabs.onUpdated.addListener(handleTabUpdated);

  // Scan when a Gmail tab gains focus
  chrome.tabs.onActivated.addListener(handleTabActivated);

  // Tab removal listener for state cleanup
  chrome.tabs.onRemoved.addListener(handleTabRemoved);

  // Track Gmail tab state (useful for periodic alarm gating)
  chrome.tabs.query({ url: 'https://mail.google.com/*' }, (tabs) => {
    if (tabs.length > 0) {
      refreshState.gmailTabActive = true;
      refreshState.gmailTabId = tabs[0].id;
    }
  });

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

  // refreshState.lastScanEnd is also in-memory and resets to 0 on every SW
  // restart, even though the real last-scan time already exists in durable
  // storage. Without this, shouldScan()/isLastScanStale() would treat a
  // just-scanned user as stale after any restart, triggering an unnecessary
  // extra full scan.
  getLastScanState().then((state) => {
    if (state.epoch_ms) {
      refreshState.lastScanEnd = state.epoch_ms;
    }
  });

  console.log(REFRESH_LOG_PREFIX, 'INITIALIZED');
}

/**
 * Get current refresh state (for debugging/UI).
 *
 * @returns {Object}
 */
function getRefreshState() {
  return {
    scanInProgress: refreshState.scanInProgress,
    lastScanStart: refreshState.lastScanStart,
    lastScanEnd: refreshState.lastScanEnd,
    gmailTabActive: refreshState.gmailTabActive,
    timeSinceLastScan: refreshState.lastScanEnd
      ? Date.now() - refreshState.lastScanEnd
      : null,
  };
}
