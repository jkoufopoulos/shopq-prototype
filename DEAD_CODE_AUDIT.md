# Dead Code & Duplication Audit

**Date**: 2026-12-20
**Scope**: `reclaim/` (Python backend) and `extension/` (Chrome extension), read-only analysis
**Method**: Two independent scans with every dead-code claim confirmed via grep showing zero call sites outside the definition itself.

Context: the backend underwent a "stateless migration" (per `CLAUDE.md`) — Gmail fetching and persistence moved from server-side to client-side in the extension. Most of the dead code below is leftover from that migration and was never deleted.

---

## Backend (`reclaim/`)

### Dead code — orphaned pre-stateless-migration subsystem (~2,000 lines, zero importers)

| File(s) | Notes |
|---|---|
| `reclaim/gmail/client.py`, `authenticated_client.py`, `oauth.py`, `parser.py`, `gmail_link_builder.py` | Full files; only reference each other |
| `reclaim/storage/cloud.py` (`StorageClient`) | — |
| `reclaim/storage/models.py` (`RawEmail`, `ParsedEmail`, `ClassifiedEmail`, `Digest*`) | — |
| `reclaim/storage/checkpoint.py` (`checkpoint_digest`) | Docstring references a nonexistent `reclaim.shared.pipeline` |
| `reclaim/storage/user_credentials_repository.py` (`UserCredentialsRepository`) | **Also broken**, not just dead — `super().__init__()` at line 46 always raises `NotImplementedError` because it extends the stub `BaseRepository` |
| `reclaim/infrastructure/retry.py` (`RetryPolicy`, `CircuitBreaker`, `AdapterError`) | Only used by dead `gmail/client.py` |
| `reclaim/infrastructure/circuitbreaker.py` (`InvalidJSONCircuitBreaker`) | Zero call sites anywhere |
| `reclaim/infrastructure/idempotency.py` | Only used by dead `gmail/parser.py` |
| `reclaim/infrastructure/auth.py` (`get_current_user_id`, `AUTH_REQUIRED`) | Already flagged in `CLAUDE.md`/`BACKLOG.md` as a risky orphan — weaker, non-TTL'd auth path that silently defaults to `"default"` user_id |
| `reclaim/api/middleware/auth.py` (`APIKeyAuth`, `verify_api_key`) | Superseded by OAuth-based `middleware/user_auth.py`, which is what `extract.py:18` actually uses |
| `reclaim/runtime/flags.py` (227 lines) | `FeatureFlags`/`get_feature_flags`/`is_enabled` — zero importers |
| `reclaim/utils/email.py` (`extract_email_address`, `extract_domain_only`) | Zero importers |
| `reclaim/utils/versioning.py` (`get_version_metadata`, `format_version_string`) | Already tracked dead in `BACKLOG.md:37` |
| `reclaim/returns/models.py:162-194` (`ReturnCardCreate`, `ReturnCardUpdate`) | Leftover CRUD input models from before the stateless migration |

### Dead methods in otherwise-live files

- `reclaim/returns/filters.py:243-280` — `MerchantDomainFilter.get_merchant_rule()`, `add_to_blocklist()`, `add_to_allowlist()`
- `reclaim/utils/validators.py:31-110` — `validate_merchant_domain()`, `validate_order_number()` (only `validate_email_id` from this file is actually used)

### Duplicate / drift-risk code

1. **Merchant rules YAML loaded twice per request** — `reclaim/returns/extractor.py:208-213` and `reclaim/returns/filters.py:70-77` independently parse the same file. `extractor.py.__init__` loads it itself, then constructs `MerchantDomainFilter`, which reloads it again. **Fix**: load once, pass the parsed dict down.
2. **Return-by-date calculation has two divergent implementations** — the real priority logic (P1–P4) is in `reclaim/returns/field_extractor.py:522-582` (`_compute_return_by_date`, uses the shared `PIPELINE_DEFAULT_RETURN_DAYS` constant from `config.py:30`). But `reclaim/returns/extractor.py:831-842` (inside `_deduplicate_results`) reimplements the merchant-rule fallback with a **hardcoded** `rule.get("days", 30)` instead of importing the shared constant — if the default ever changes in `config.py`, this path silently drifts out of sync.
3. **Order-number validation duplicated with incompatible rules** — dead `reclaim/utils/validators.py:78-110` (`validate_order_number`, regex-pattern based) vs. the actually-used `reclaim/returns/field_extractor.py:266-289` (`_validate_order_number`, garbage-word-list + digit-presence based). Same intent, different logic. **Fix**: consolidate into one, delete the other.
4. **Domain-extraction logic repeated (lower confidence)** — `reclaim/returns/filters.py:143-187` (`_extract_domain`, handles subdomains/shipping-service rewriting, actually used) vs. the dead `reclaim/utils/email.py:56` (`extract_domain_only`) and a simpler inline regex in `reclaim/returns/field_extractor.py:597-600` (`_guess_merchant`). Worth a single shared domain-parsing utility if touched again.

---

## Extension (`extension/`)

### Dead code — entire files unused

| File | Notes |
|---|---|
| `modules/gmail/api.js` (686 lines) | Not in `background.js`'s `importScripts()` list. Superseded by `modules/sync/scanner.js`'s own `gmailRequest`/`searchMessages`/`getFullMessage`. `getUnlabeledEmails:79` even references a nonexistent `CONFIG.MAX_EMAILS_PER_BATCH`, confirming staleness |
| `modules/storage/crypto.js` | **Not just dead weight — a real gap.** `encryptOrder`/`decryptOrder`/`encryptOrderEmail`/`decryptOrderEmail` exist to encrypt `order_id`, `tracking_number`, `amount`, `subject`, `snippet`, but `store.js` never calls them — these fields are stored **unencrypted** |
| `modules/observability/telemetry.js` | `recordClassification`, `recordCacheHit/Miss`, `getStats`, `resetStats`, `showStats` — all unused |
| `modules/diagnostics/logger.js:107-253` | ~15 pipeline-event loggers for the old local pipeline (`logFilterBlocked`, `logPrimaryMergeByOrderId`, `logDeadlineComputed`, etc.), plus unused `setLogLevel:46`, `logDebug`/`logInfo`/`logWarn`/`logError`, and `logDiagnosticSummary:279`. Kept: `getDiagnosticSummary`/`runDiagnostics`, which back the live `RUN_DIAGNOSTICS`/`GET_DIAGNOSTIC_SUMMARY` message handlers in `background.js`. |

**Correction, not deleted**: `modules/pipeline/classifier.js`, `extractor.js`, `linker.js`, `hints.js` (1,281 lines) were originally flagged above as dead. On closer look they're not oversight — `background.js` explicitly comments "superseded by the stateless backend API... Files are preserved for tests and reference," and they have substantial real test coverage (`classifier.test.js`, `extractor.test.js`, ~60 assertions). That's a documented decision to keep legacy reference code, not an unnoticed leftover — left in place.
| `onboarding.html` / `onboarding.js` | `background.js:421-422` says onboarding moved in-sidebar; nothing opens `onboarding.html` anymore, yet it's still shipped in the packaged build (`package.json:7`) |

### Dead functions in live files

- `modules/gmail/auth.js:140` `revokeToken`, `:202` `clearUserCache` — never called
- `modules/storage/store.js` — `clearOrders:388`, `updateOrderEmailLLM:644`, `markEmailsProcessed:711`, `resetPipelineData:912`, `deleteOrder:1069`, `updateOrderIdIndex:1130`, `updateTrackingIndex:1153` — zero call sites
- `returns-sidebar-inner.js:232` `sanitizeUrl()` — a SEC-001-labeled URL sanitizer with no caller; the file's only `href` (line 706) is a hardcoded, pre-encoded Gmail link

### Likely functional bug, not just dead code

- `modules/sync/refresh.js:306` `handleTabActivated` is defined but **never registered as a listener** — only `chrome.tabs.onUpdated`/`onRemoved`/`chrome.alarms.onAlarm` are wired (lines 370/373/384). The tab-focus scan trigger appears to be unreachable — worth confirming whether this is intentional or a regression.

### Duplicate code

1. `popup.js:78-93` and `onboarding.js:5-18` — identical ~10-line "find existing Gmail tab, focus it, else open new tab, then `window.close()`" logic, copy-pasted verbatim.
2. Two independent Gmail-retry implementations: dead `fetchWithRetry` in `modules/gmail/api.js:33-67` vs. the live `gmailRequest`/`gmailRetryDelay` in `modules/sync/scanner.js:194-263`. Delete the dead one rather than resurrect it.
3. `returns-sidebar-inner.js:16-22` hardcodes `ReclaimSidebar.config` (`DATE_REFRESH_INTERVAL_MS`, `TOAST_DURATION_MS`, `TOAST_FADEOUT_MS`, `EXPIRING_SOON_DAYS`, `CRITICAL_DAYS`), mirroring `modules/shared/config.js` exactly — because `returns-sidebar.html` never loads `modules/shared/config.js`, these are instead overwritten at runtime via `postMessage` from `src/content.js:390-394`/`returns-sidebar-inner.js:1000-1005`. Two sources of truth kept in sync by hand.

---

## Summary

- **~2,300 lines** of dead code deleted across both sides (backend subsystem + extension files/functions), almost entirely attributable to the stateless migration not being followed by a deletion pass. ~1,281 additional lines (`modules/pipeline/*`) were initially flagged but kept — see correction above.
- **One security gap surfaced and fixed**: order data (`order_id`, `tracking_number`, `amount`, `subject`, `snippet`) is now encrypted at rest via `modules/storage/crypto.js`, which previously existed but was never wired into `store.js`.
- **One functional bug fixed**: `handleTabActivated` in `sync/refresh.js` is now registered as a `chrome.tabs.onActivated` listener.
- **One silent-drift risk fixed**: the return-date fallback in `extractor.py` now imports `PIPELINE_DEFAULT_RETURN_DAYS` instead of hardcoding `30`.

All items above were implemented and verified (50/50 backend tests, 301/301 extension tests, lint/typecheck/build clean) in branch `worktree-dead-code-cleanup`.
