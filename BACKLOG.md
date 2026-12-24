# Backlog

Known issues and planned work not yet scheduled. See `CLAUDE.md` for the
critical P0/P1 items tracked there; this file collects additional items as
they're discovered during development.

## From the 2026-12-20 Gemini/entity-resolution investigation

- **[ ] Model/prompt/connector separation** — prompts are hardcoded as
  class/module constants mixed into `returnability_classifier.py` and
  `field_extractor.py`'s business logic, and the model connector
  (`reclaim/llm/gemini.py` + `reclaim/llm/retry.py`) is Gemini-specific by
  name *and* by exception type. No mechanical way to confirm a model swap
  (version or provider) doesn't regress quality.
  Full design: `docs/superpowers/specs/2026-12-20-llm-connector-prompt-separation-design.md`
  (approved, not yet implemented).

- **[ ] `merchant_domain` extraction breaks for Shopify-hosted stores** —
  the extracted `merchant_domain` for many Shopify storefronts resolves to
  the shared transactional-email relay domain (e.g. `shopifyemail.com`)
  instead of the actual storefront's domain (e.g. `sownagain.com`). Any
  domain-keyed merchant-rule or default-return-window lookup misses for
  these orders, since rules are keyed by real storefront domains. Likely
  affects every Shopify-hosted merchant, not just one store.

- **[ ] Backend never sends raw `return_window_days` / `explicit_return_by_date`
  to the extension** — `convertReturnCardToOrder()` (`extension/modules/sync/scanner.js`)
  only receives the backend's already-computed `return_by_date` + `confidence`,
  never the inputs that produced them. This forced a client-side workaround
  (store.js's deadline-reanchor guard, added 2026-12-20) to stop a later
  email's failed recompute from overwriting a known-good deadline — but the
  client still can't *correctly* recompute a deadline itself when an anchor
  date improves (e.g. order confirmation → delivery), since it's missing the
  policy inputs. Sending those raw fields through would let the client
  recompute correctly instead of just defensively preserving the old answer.

- **[ ] `reclaim/utils/versioning.py` is dead code** — `get_version_metadata()`/
  `FULL_VERSION` aren't called anywhere, despite the module's own docstring
  claiming version metadata "must be logged with every classification."
  Covered as a fix-in-place-but-not-wired-up item in the connector/prompt
  spec above; wiring it into `classifier.py`/`field_extractor.py`'s actual
  `log_event(...)` calls is separate follow-up work.

## Testing & eval infrastructure

- **[ ] No CI exists at all** — no `.github/workflows/`, no scheduled job of
  any kind. The `.env.example` "Quality Monitor Settings"
  (`CHECK_INTERVAL_MINUTES`, `QUALITY_WEBHOOK_PORT`, etc.) describe a
  monitor that was never built. Today's Gemini model retirement (Google
  deprecated `gemini-2.0-flash-001` server-side — no code on our end
  changed) went undetected until someone happened to poke at it by hand.
  Two things worth doing here, either together or separately:
  - A **scheduled** eval run (daily/weekly) hitting the real Gemini API
    with a handful of synthetic cases, purely to catch *external*
    breakage (model deprecations, API changes) independent of whether
    anyone touched the code that day.
  - A **pre-merge gate** that runs `tests/eval/` (once wired to the
    baseline/diff comparison proposed in the connector/prompt spec above)
    on any change touching prompts, model config, or the LLM connector.

- **[ ] `tests/eval/baseline.json` only covers the `amazon`-tagged subset
  (29 of 120 synthetic cases)** — it was generated with `--tag amazon`,
  not a full run. Why: a full 120-case `--batch` run exceeds
  `run_evals.py`'s hardcoded 120s client-side `httpx` timeout under real
  Gemini API latency (confirmed during this branch's Final Verification).
  `compare_baseline.py` now records the `--tag`/case-ID scope a baseline
  was generated with (`_baseline_meta`) and warns loudly when a compare
  run's population doesn't match it, so this gap is at least visible —
  but the gate still only protects the amazon subset. Follow-up: either
  raise `run_evals.py`'s client timeout (currently `timeout=120.0` on the
  batch POST, `tests/eval/run_evals.py` — check the current line number,
  don't just trust this one) for baseline-generation runs specifically,
  or split the full run into tag-scoped batches and merge the resulting
  case sets into one baseline, then regenerate `baseline.json` against
  the full 120.

- **[ ] Multi-email order-lifecycle test coverage is thin** — the
  2026-12-20 deadline-reanchor bug (fixed in `store.js`) lived in
  client-side entity-resolution/merge logic that only manifests when the
  *same real order* arrives as multiple emails across separate scan
  batches over time. `tests/eval/`'s synthetic fixtures are single-email
  and can't exercise this; the two regression tests added to
  `store.test.js` cover only the one reanchor path. Worth generalizing
  into a proper suite covering the other merge paths in `upsertOrder()`
  (entity resolution across batches, terminal-status preservation,
  source_email_ids accumulation).

## Stale documentation found along the way (not fixed, just noted)

- [x] `CLAUDE.md`'s "Single Database Principle" / SQLite section described an
  architecture superseded by the stateless migration (commit `7ce3c6d`) —
  there is no `reclaim/data/reclaim.db` or `reclaim/infrastructure/database.py`
  anymore; the backend is stateless and the extension persists data
  client-side. Fixed 2026-12-20 — see `CLAUDE.md`'s Project Overview,
  "Single Database Principle," and Known Issues sections, now scoped to
  reality (OAuth credentials are the only server-side persistence).
- `.env.example` / `deploy.sh` referenced `GOOGLE_CLOUD_PROJECT=shopq-467118`
  while the real deployed project is `relaim` — fixed as part of the Gemini
  model-name fix this session, flagging here only so the mismatch's history
  isn't lost.

## GTM readiness — findings from 2026-12-20 engineering review, ranked by launch risk

`CLAUDE.md`'s "Known Issues" section listed three P0s (no auth, shared
`default_user`, extension XSS) as unaddressed. All three turned out to be
substantially fixed already; `CLAUDE.md` has been corrected. What's below is
what's *actually* still open, ranked by how much it matters before shipping
to real users — not by abstract severity.

### P0 — fix before GTM (will cause real user-visible harm or data loss at launch)

- **[x] Live bug: per-user LLM rate limiter was broken** —
  `_check_llm_rate_limit` in `reclaim/api/routes/extract.py` read
  `user.user_id`, but `AuthenticatedUser` (`user_auth.py`) only defines
  `.id`. This dependency is wired live (`Depends(_check_llm_rate_limit)` on
  a mounted route), so every request hitting it raised `AttributeError` —
  the cost-abuse guard on the LLM endpoint was not just unenforced, it was
  actively crashing the request. Caught by `mypy` (`attr-defined`); confirms
  the value of wiring CI up today rather than later. Fixed 2026-12-20.

  **Correction to this file's previous entry**: the "OAuth credentials
  don't survive a Cloud Run restart" item below was wrong and has been
  replaced — the real finding is that server-side OAuth credential storage
  isn't fragile, it's dead and unreachable (see next item).

- **[ ] Delete four orphaned files from the pre-stateless architecture**:
  `reclaim/infrastructure/auth.py`, `reclaim/storage/user_credentials_repository.py`,
  `reclaim/gmail/oauth.py`, `reclaim/gmail/authenticated_client.py`. None are
  imported by anything reachable from `reclaim/api/app.py` (only
  `health_router` and `extract_router` are mounted). Gmail OAuth is actually
  handled client-side by the extension (`extension/modules/gmail/auth.js`
  via `chrome.identity`). `user_credentials_repository.py` depends on
  `reclaim/storage/__init__.py`'s `BaseRepository`, whose `__init__`
  unconditionally raises `NotImplementedError` — confirming nothing live
  calls it, since it would crash instantly if it did. Low risk as dead code,
  but a real risk if a future change wires one of these back in expecting
  it to work (it would crash) or silently falls back to `"default"` user_id
  (`authenticated_client.py`'s default param) — a latent cross-user mixup
  if ever resurrected without noticing it's non-functional. Cheap, safe
  deletion; removes four foot-guns before more people touch this code.

### P1 — fix soon after launch (matters once there's real traffic/scale)

- **[ ] In-memory rate limiting (`TTLCache`) doesn't survive multiple Cloud
  Run instances** — fine at low/single-instance traffic, breaks down as soon
  as autoscaling kicks in. Already tracked in `CLAUDE.md`.
- **[x] No CI pipeline at all** — fixed 2026-12-20:
  `.github/workflows/ci.yml` now runs `make lint` (ruff format + check),
  `make typecheck` (mypy), and `make test` (pytest) on every push/PR to
  `main`. Backend only — see next item.
- **[ ] `make lint`/`make test`'s extension hooks are silently no-ops** —
  the `Makefile`'s `EXT_DIR := frontend/extension` doesn't match the real
  directory (`extension/`), so `[ -f "$(EXT_PKG)" ]` is always false and
  the extension's lint/test commands never run, with no visible failure
  (`|| true` swallows it). The new CI workflow inherits this gap — it only
  covers the Python backend. Fix the path and wire extension tests into CI
  as a follow-up.
- **[ ] Test coverage is concentrated almost entirely in the extraction
  pipeline** (`test_extraction_pipeline.py`, ~all of the 50 test functions
  `pytest` actually collects in the repo) — no test coverage for auth, rate
  limiting, or the OAuth credential storage layer. The parts of the system
  most likely to cause silent user-facing failures (auth, credential
  persistence) are the least tested.

### P2 — hygiene, not launch-blocking

- **[ ] `mypy` is configured but not enforcing** —
  `disallow_untyped_defs = false`, `check_untyped_defs = false`. Type
  checking is advisory only; worth tightening once the API surface
  stabilizes post-launch.
