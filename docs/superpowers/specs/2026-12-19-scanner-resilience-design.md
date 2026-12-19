# Scanner resilience: surviving a 60-day backlog without losing emails or new privacy risk

## Problem

`scanPurchases()` (`extension/modules/sync/scanner.js`) is supposed to scan up to 60 days of
Gmail history on a user's first real scan (`CONFIG.SCAN_WINDOW_FULL = 60`, triggered by
`onGmailLoad()` in `refresh.js`), but in practice it breaks down against any inbox with a
non-trivial backlog of purchase emails. Observed in a live test against an account with ~1,270
inbox messages:

- Gmail API calls start succeeding, then increasingly return `403` as the scan continues —
  the signature of Gmail's per-user rate limit, not an auth/scope problem (the same token,
  same endpoint, succeeds early and fails later).
- `scanner.js:642-647` catches *any* error from the full-body fetch — including a transient
  rate-limit 403 — and calls `markEmailProcessed(messageId)` regardless. That email is now
  permanently excluded from every future scan. A real purchase, inside its return window, can
  be silently and irrecoverably dropped on the very backfill that was supposed to catch it.
- The incremental-scan check (`scanner.js:610-616`) only short-circuits *after* already paying
  for a Gmail `messages.get` metadata call. Every already-processed message in the matched set
  still costs a full API call before being discarded — pure waste that makes the rate-limit
  problem worse than it needs to be.
- None of this is checkpointed at the Gmail-fetch level. Only the backend batch-send phase
  checkpoints (`scanner.js:745-763`). If the service worker is killed mid-collect (Chrome can
  kill an idle service worker at any time), fetch progress for the current invocation is lost.

Separately: `refresh.js`'s own header comment claims "Full scan: 14 days" — that's stale;
`config.js` has had `SCAN_WINDOW_FULL: 60` for a while. The 60-day full scan was already the
intended behavior; it has just never worked reliably at that depth. Fixing it is a correctness
fix, not a new feature.

## Constraint that shapes the design

The operator (Justin) must never hold a standing, independent ability to read a user's Gmail —
only the extraction pipeline (via Gemini, already redacting PII before the LLM sees it per
`CLAUDE.md`) touches email content, and only for the duration of an explicit user-triggered
scan. This rules out a backend that stores a refresh token and can fetch Gmail on its own
schedule. All Gmail API calls stay client-side, using the short-lived token
`chrome.identity.getAuthToken()` already provides.

## Goals

1. A 60-day backfill completes without losing emails to transient errors.
2. Recurring scans (periodic/focus/manual) stop paying Gmail API quota for messages already
   known to be processed.
3. A large backfill survives the Chrome service worker being killed or restarted mid-scan.
4. No new standing credential, no backend-side Gmail access, no change to what data reaches
   the backend (still just the emails that pass the local filter, same as today).

## Non-goals (deferred, not part of this change)

- Moving any part of Gmail fetching to the backend (**Approach B** from the earlier design
  discussion). Worth revisiting later only if "survives closing the laptop mid-backfill"
  becomes an actual user complaint — it isn't today.
- Requesting a Gmail API project quota increase from Google. Orthogonal to this fix and only
  useful once there are many concurrent users, not a single large inbox.
- Changing the Stage 1/2/3 extraction pipeline itself, or the backend batch endpoint.

## Design

### Fix 1 — Exponential backoff with jitter on retryable Gmail errors

`gmailRequest()` (`scanner.js:159-177`) currently throws immediately on any non-OK response.
Change it to:

- Parse the JSON error body on failure (Gmail API returns `error.errors[].reason`, e.g.
  `rateLimitExceeded`, `userRateLimitExceeded`, `backendError`) rather than only looking at the
  HTTP status, since `403` alone is ambiguous (it also covers `insufficientPermissions`, which
  is terminal, not retryable).
- Classify each error as **retryable** (`rateLimitExceeded`, `userRateLimitExceeded`,
  `backendError`, any `5xx`, or a `429`) or **terminal** (everything else — bad request,
  insufficient permission, not found). Attach `error.retryable = true/false` to the thrown
  error so callers can branch without re-deriving classification.
- On a retryable error, retry with exponential backoff + jitter: base 1000ms (Google's own
  guidance for Gmail API errors is "start retry periods at least one second after the error"),
  doubling each attempt, capped at 16s, up to 5 attempts, honoring a `Retry-After` header if
  present. This
  lives inside `gmailRequest()` itself so `searchMessages()`, `getMessageMetadata()`, and
  `getFullMessage()` all get it for free — no caller changes needed beyond reacting to
  `error.retryable` if every retry is exhausted.

### Fix 2 — Don't mark an email "processed" on a retryable failure

`scanner.js:642-647`'s catch block changes from unconditionally marking the email processed to:

```js
} catch (error) {
  console.warn(SCANNER_LOG_PREFIX, 'Failed to fetch body:', messageId, error.message);
  if (!error.retryable) {
    await markEmailProcessed(messageId);   // genuinely nothing useful here — don't retry it
    stats.processed++;
  } else {
    stats.errors++;                        // left unprocessed — next scan will retry it
  }
  continue;
}
```

The metadata-fetch catch block (`scanner.js:669-672`, the outer per-message try/catch) already
leaves the message unmarked on error — that behavior is correct and stays as-is; Fix 1's retry
layer just means it's now reached only when retries are truly exhausted.

### Fix 3 — Push the incremental cutoff into the Gmail search query

Today, `dateQuery = newer_than:${window_days}d` bounds the query to "within N days of today."
The incremental skip against `lastScan.internal_date_ms` happens client-side, after the
metadata call already happened (`scanner.js:558`, `594-616`).

Change: when `incremental` is true and a cursor exists, also add
`after:<cursor_date>` to the query sent to `searchMessages()`, so Gmail's own index excludes
already-scanned messages from the `messages.list` results entirely — no metadata call spent on
them at all.

Gmail's `after:`/`before:` search operators are day-granular, not second-precision, so this is
an *optimization*, not a correctness guarantee on its own — a message from earlier the same day
as the cursor could still come back. The existing `internal_date_ms` comparison
(`scanner.js:610-616`) stays in place as the precise correctness backstop; it just stops being
the primary (and expensive) filter.

### Fix 4 — Chunked, checkpointed execution across scan cycles

Cap the number of new messages processed per `scanPurchases()` invocation
(`MAX_MESSAGES_PER_SCAN_CYCLE`, new config value — starting point 150). When the cap is hit:

- Stop the collect loop, checkpoint `updateLastScanState()` with the date of the last message
  actually handled (same mechanism already used for backend-batch checkpointing, just invoked
  one layer earlier).
- Return a result indicating the scan is partial (`stats.capped: true`).
- Rely on the next naturally-occurring trigger to continue — which Fix 3 makes cheap, since
  the query itself now starts past the checkpoint.

**The window-size gap this creates, and how it's closed:** `triggerScan()` currently picks a
fixed `window_days` per trigger type — `FULL=60`, `FOCUS=7`, `PERIODIC=3`, `MANUAL=30`
(`refresh.js`, `config.js`). If a 60-day backfill gets capped partway through, the *next*
trigger to fire might be the 45-minute periodic alarm with only a 3-day window — which would
never reach back far enough to finish the backlog, silently stranding it.

Fix: add a persisted `backfillComplete` boolean (alongside the existing scan-state keys). While
it's `false`, `triggerScan()` ignores the calling trigger's normal window and uses
`SCAN_WINDOW_FULL` (60) instead — so periodic/focus/manual triggers all keep making forward
progress on the backfill, regardless of which one happens to fire next. Once a cycle's collect
loop exhausts the candidate set *without* hitting the per-cycle cap (meaning nothing left
within the 60-day boundary), set `backfillComplete: true`, and triggers revert to their normal
per-type windows.

### Data/state changes

- New storage key: `backfillComplete: boolean`, defaulting to `false` for every user, including
  existing installs. The old code never tracked whether a prior full scan genuinely finished
  (that's the bug this spec fixes), so there's no reliable signal to grandfather anyone in as
  already-complete. In practice this costs existing users almost nothing: thanks to Fix 3, a
  backfill pass over an inbox that's already mostly processed excludes nearly everything at the
  query level and flips to `complete` within its first cycle.
- New config constant: `MAX_MESSAGES_PER_SCAN_CYCLE` in `config.js`.
- `ScanResult.stats` gains `capped: boolean` so callers (and logs) can distinguish "finished"
  from "made progress, more to do."
- No changes to backend API, storage schema, or the batch-processing endpoint.

### Error handling policy (summary table)

| Error source | Classification | Behavior |
|---|---|---|
| `rateLimitExceeded` / `userRateLimitExceeded` / `backendError` / `5xx` / `429` | Retryable | Backoff + retry inside `gmailRequest()`; if exhausted, leave email unprocessed for next scan |
| `insufficientPermissions`, `400`, `404` | Terminal | No retry; mark processed (nothing to gain from retrying) |
| Body extraction failure after a successful fetch (empty/unparseable payload) | Terminal | Unchanged from today — mark processed, skip |

### Testing

- Unit tests for `gmailRequest()`'s retry classification: mock `fetch` returning each error
  reason/status, assert correct `retryable` flag and retry-vs-no-retry behavior, with fake
  timers for backoff delays.
- Unit test for the Fix 2 catch block: a retryable error must *not* call
  `markEmailProcessed`; a terminal error must.
- Unit test for query construction (Fix 3): given a cursor, the built query string contains
  `after:`; without one (first-ever scan), it doesn't.
- Integration test (existing `tests/` pattern, `RECLAIM_USE_LLM=false` equivalent for the
  extension side if one exists, otherwise a scripted mock-fetch test): simulate a backlog larger
  than `MAX_MESSAGES_PER_SCAN_CYCLE`, drive two consecutive `scanPurchases()` calls, assert the
  second call's query excludes messages the first already handled, and that total emails
  processed across both calls equals the full backlog with none silently dropped.
- Manual verification: rerun the live Gmail scan test (same account/inbox used during this
  investigation) and confirm the Network tab no longer shows a degrading success-rate pattern,
  and that `chrome.storage` shows previously-"lost" emails are not marked processed until
  genuinely handled.

## Future work (explicitly deferred)

- **Approach B** (transient backend-assisted fetching): if users report backfills not
  completing because they close the Gmail tab before enough scan cycles have run, revisit
  moving the fetch loop to a backend job that borrows the short-lived access token for one job
  and discards it immediately after — no refresh token, no standing access. Not needed today.
- Gmail API project quota increase request — relevant once there are enough concurrent users
  that per-project (not per-user) quota becomes the bottleneck, not before.
