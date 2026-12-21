# Large-inbox notice + fast backfill cycle-chaining

## Context

A large (e.g. 1300-email) inbox now backfills safely across multiple capped scan
cycles (prior work), but today that's invisible to the user — the onboarding scan
screen just shows a generic spinner with rotating subtitles, with no acknowledgment
that this particular inbox is going to take a while, and no indication of how long
it's already been running.

Separately, cycles currently only chain via the 45-minute periodic alarm — and that
alarm is gated on the Gmail tab being open and active. A large backfill could take
hours of wall-clock time waiting on that cadence, even though each individual cycle
itself is fast.

This spec covers both together, because they're linked: a "large inbox, this will
take a minute or two" timer is only honest if cycles actually chain quickly. Without
fixing the cadence first, the timer would tick through up-to-45-minute idle gaps
between cycles, showing a wildly inflated and misleading elapsed time.

## Goals

1. The instant we know an inbox has more purchase candidates than fit in one scan
   cycle, tell the user — don't make them wait and wonder.
2. That acknowledgment is a fact (candidate count vs. the per-cycle cap), not a
   guess about how long anything will take.
3. Backfill cycles chain within about a minute of each other, not up to 45 minutes,
   regardless of whether the Gmail tab stays open.
4. The onboarding scan view doesn't prematurely advance to the "scan complete"
   wizard after just the first of several cycles.

## Design

### A. Fast backfill cycle-chaining (`extension/modules/sync/refresh.js`)

Add a second Chrome alarm, independent of the existing `PERIODIC_ALARM_NAME`
(`REFRESH_CONFIG`, line 28-35) — `BACKFILL_ALARM_NAME`. Unlike the periodic alarm,
it is **not** gated on `refreshState.gmailTabActive` — a backfill should keep
progressing with Gmail closed, since the work happens in the service worker
regardless of tab state.

- New config constant `CONFIG.BACKFILL_ALARM_INTERVAL_MS` (`extension/modules/shared/config.js`),
  set to `60 * 1000` — Chrome enforces a 1-minute minimum on repeating alarms (this
  project's `minimum_chrome_version: 116` already assumes that floor), so 1 minute
  is the fastest safe cadence, not an arbitrary choice.
- New functions mirroring the existing `startPeriodicAlarm()`/`stopPeriodicAlarm()`
  pattern (refresh.js:250-271): `startBackfillAlarm()`, `stopBackfillAlarm()`.
- New `onBackfillAlarm()` handler, parallel to `onPeriodicAlarm()` (refresh.js:210-225)
  but without the `gmailTabActive`/`shouldScan()` gates — it exists specifically to
  keep making progress:
  ```js
  async function onBackfillAlarm() {
    console.log(REFRESH_LOG_PREFIX, 'ON_BACKFILL');
    if (await getBackfillComplete()) {
      stopBackfillAlarm();
      return null;
    }
    return triggerScan(SCAN_WINDOWS.FULL, 'backfill');
  }
  ```
- `handleAlarm()` (refresh.js:278-284) gets a second branch for
  `REFRESH_CONFIG.BACKFILL_ALARM_NAME`, calling `onBackfillAlarm()`.
- In `triggerScan()` (refresh.js:111-168), right where `backfillComplete` is already
  read (line 128) and where it's already set to `true` on genuine completion
  (line 143-145): stop the alarm on completion, start it (idempotently — both
  start functions already no-op if the alarm exists) whenever backfill is still
  known incomplete after this scan:
  ```js
  if (effective_window_days === SCAN_WINDOWS.FULL && !result.stats.capped) {
    await setBackfillComplete(true);
    stopBackfillAlarm();
  } else if (!backfillComplete) {
    await startBackfillAlarm();
  }
  ```
- `initializeRefreshSystem()` (refresh.js:366-388): on service-worker startup,
  check `getBackfillComplete()` once and start the alarm immediately if still
  incomplete — `chrome.storage` and `chrome.alarms` both persist across service
  worker restarts/browser relaunches, but the in-memory `refreshState` doesn't, so
  this check is what resumes a half-finished backfill without needing a tab event
  to kick it off again.

The existing `onPeriodicAlarm()`/`PERIODIC_ALARM_NAME` stay exactly as they are —
this is additive, for the routine-incremental-scan case once backfill is done.

### B. Detecting "large inbox" (`extension/modules/sync/scanner.js`)

Right after the Gmail search completes and `allMessageIds` is finalized
(scanner.js:679, the `'TOTAL_UNIQUE'` log line) — before any of the expensive
per-email metadata/body-fetch work in Phase 1 begins — broadcast the count once:

```js
broadcastScanProgress({
  phase: 'sizing',
  total: allMessageIds.size,
  large: allMessageIds.size > CONFIG.MAX_MESSAGES_PER_SCAN_CYCLE,
});
```

`large` is a fact, not an estimate: if the candidate count already exceeds the
per-cycle cap, this scan **will** need more than one cycle, full stop. Reuses the
existing `broadcastScanProgress()` helper (scanner.js:20-28) and the existing
`SCAN_PROGRESS_NOTIFICATION` message type — no new message type needed, just a new
`phase` value alongside the existing `'processing'` one (scanner.js:799-804).

### C. Relay (`extension/src/content.js`)

`handleBackgroundScanMessage()` (content.js:659-678) explicitly whitelists which
fields get relayed from `SCAN_PROGRESS_NOTIFICATION` into `RECLAIM_SCAN_PROGRESS` —
add the two new fields:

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

### D. Onboarding UI (`extension/returns-sidebar-inner.js`)

**New handling for the `'sizing'` phase.** The existing `RECLAIM_SCAN_PROGRESS`
handler (lines 1067-1082) currently returns immediately during onboarding ("the
scanning animation is enough") — add a branch for `phase === 'sizing'` *before*
that early return, since this is exactly the case we want to act on during
onboarding:

```js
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
  // ...unchanged...
```

**New `showLargeInboxNotice()` / `stopLargeInboxNotice()`**, replacing the
`.onboarding-scan` content (normally rendered by `renderScanningAnimation()`,
lines 1227-1254) with a large ticking timer + the agreed copy:

```js
let _largeInboxTimerInterval = null;
let _largeInboxElapsedSeconds = 0;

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

function stopLargeInboxNotice() {
  if (_largeInboxTimerInterval) {
    clearInterval(_largeInboxTimerInterval);
    _largeInboxTimerInterval = null;
  }
}
```

Needs matching CSS for `.onboarding-scan-large`/`.onboarding-scan-timer` (large,
bold, prominent — following the existing `.onboarding-scan-title`/
`.onboarding-scan-subtitle` conventions already in the stylesheet, just sized up for
the timer itself as the focal element).

Because the timer only starts ticking once `showLargeInboxNotice()` is called
(right after the 'sizing' broadcast, before the slow per-email work begins) and
cycles now chain within about a minute of each other (part A), the timer reads as
genuine elapsed scanning time, not inflated by idle gaps.

**Fix the premature onboarding advancement.** Today, `RECLAIM_SCAN_COMPLETE`
(lines 1085-1114) unconditionally sets `hasCompletedFirstScan = true` and starts
the post-scan wizard — including after a *capped* cycle, which is wrong once more
backfill work remains. Guard on `stats.capped` (already present on
`event.data.result.stats`, confirmed already flowing through from
`refresh.js`'s `SCAN_COMPLETE_NOTIFICATION` → `content.js`'s relay → here — no new
plumbing needed for this part):

```js
if (event.data?.type === 'RECLAIM_SCAN_COMPLETE') {
  console.log('Reclaim Returns: Scan complete', event.data);

  const capped = event.data.result?.stats?.capped === true;
  const isOnboardingScan = !ReclaimSidebar.state.onboardingCompleted && !ReclaimSidebar.state.hasCompletedFirstScan;

  if (isOnboardingScan && capped) {
    // More cycles remain — the backfill alarm will trigger the next one
    // shortly. Keep the scanning view (and the large-inbox timer, if
    // showing) up; don't advance to the wizard yet.
    return;
  }

  ReclaimSidebar.state.hasCompletedFirstScan = true;
  refreshBtn.classList.remove('scanning');
  refreshStatus.textContent = '';
  if (_scanSubtitleTimer) { clearInterval(_scanSubtitleTimer); _scanSubtitleTimer = null; }
  stopLargeInboxNotice();

  // ...rest of the handler unchanged (pendingScanToast, fetchReturns(), startWizard())...
}
```

This early-return is safe: `event.data.type` is singular per message, so skipping
the rest of this specific `if` block's body never skips handling for a *different*
message type (those are separate top-level `if` checks on the same listener, not
else-if branches of this one).

## Non-goals (explicitly out of scope here)

- The rest of the earlier "honest completion signal" work (fixing the generic
  "Scan complete" *toast* text for non-onboarding re-scans, and the popup's own
  progress awareness) — this spec only fixes the onboarding-advancement bug
  insofar as it's required for the timer to persist correctly across cycles.
- Wiring up `chrome.notifications` for a true backfill-complete OS notification —
  separate, independent piece of earlier-discussed work, not needed for this.
- Any change to `onPeriodicAlarm()`'s existing tab-gating — untouched, still
  routine-incremental-scan-only.

## Testing

- Extension `npm test`: extend `extension/tests/unit/refresh.test.js` (already has
  the mock pattern for `getBackfillComplete`/`setBackfillComplete`/`scanPurchases`)
  with cases for: `onBackfillAlarm()` triggers a scan when incomplete and stops
  itself when complete; `triggerScan()` starts the backfill alarm when a cycle
  comes back still capped, and stops it on the uncapped-completion transition;
  `initializeRefreshSystem()`'s resume-on-startup check starts the alarm when
  backfill is incomplete.
- No automated test exists today for `returns-sidebar-inner.js` (it's plain DOM
  manipulation with no test harness in this repo) — verify the UI pieces (new
  `'sizing'` handling, `showLargeInboxNotice()`/`stopLargeInboxNotice()`, the
  guarded `RECLAIM_SCAN_COMPLETE` advancement) manually end-to-end instead:
  temporarily lower `MAX_MESSAGES_PER_SCAN_CYCLE` in a local build to force a
  multi-cycle backfill against a modest-sized real inbox, then confirm: the large
  timer appears almost immediately (not after a long wait), keeps ticking across
  at least two cycles without resetting or freezing for 45 minutes, a new backfill
  alarm appears in `chrome.alarms.getAll()` (service worker console) and fires on
  its own roughly every minute, the timer and onboarding scan view disappear only
  once the truly-uncapped final cycle completes, and `chrome.alarms.getAll()`
  shows the backfill alarm cleared at that point.
