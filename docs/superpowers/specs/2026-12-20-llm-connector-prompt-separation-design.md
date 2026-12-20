# LLM Connector / Prompt Separation — Design

## Background

While verifying that Gemini calls actually work end-to-end (triggered by the scanner-resilience
work), we found the configured model (`gemini-2.0-flash-001`) had been retired by Google —
every real LLM call would 404. That failure was invisible because `RECLAIM_USE_LLM` defaults to
`false`, so the classifier/extractor silently skip LLM calls and return defaults instead of
erroring. Separately, `reclaim/llm/gemini.py`'s documented "Vertex AI → google-generativeai
fallback" only triggered on `ImportError`, never on an actual auth failure — so a local dev
machine with a valid `GOOGLE_API_KEY` but no GCP credentials would still fail, not fall back.

Both of those were fixed as immediate bugs (model name bumped to `gemini-3.8-flash`; fallback
now checks `google.auth.default()` instead of only catching `ImportError`). This spec covers the
longer-term fix: today, prompts (templates, system instructions, response schemas) are hardcoded
as class/module constants mixed directly into `reclaim/returns/returnability_classifier.py` and
`reclaim/returns/field_extractor.py`'s business logic, and the model connector
(`reclaim/llm/gemini.py` + `reclaim/llm/retry.py`) is Gemini-specific by name *and* by exception
type (`google.api_core.exceptions` imported directly in `retry.py`). There's no seam to swap a
model (version or provider) through, and no mechanical way to confirm a swap didn't regress
quality — today's incident (a dead model silently defaulting to "skip LLM entirely") is exactly
the failure mode this is meant to prevent from recurring unnoticed.

## Goal

Separate three concerns that are currently entangled in the same files:

1. **Prompts** (natural-language templates + system instructions) — should be plain-text
   artifacts whose changes are visible as content diffs in review, not buried in code diffs.
2. **Model connector** (how a prompt actually gets sent to a provider and a response comes back)
   — should be swappable (model version today, provider later) behind a small interface, with
   zero provider-specific exception types leaking into shared retry logic.
3. **Verification that a swap didn't regress quality** — should be a mechanical gate against the
   existing `tests/eval/` harness, not a manual "looks fine to me."

Scope is deliberately narrowed to what's proven necessary: build the connector interface
generically enough that a second provider (Claude, OpenAI) could be added later without touching
prompts or business logic, but *only* ship a Gemini implementation now. `.env.example` has unused
`ANTHROPIC_API_KEY`/`OPENAI_API_KEY` placeholders suggesting someone once imagined multi-provider
support, but nothing consumes them today — that's a hint worth designing around, not a
requirement to build against.

## Non-Goals

- No second connector implementation (Claude/OpenAI) in this pass.
- No change to the three-stage extraction pipeline's architecture (filter → classify → extract).
- No change to `RECLAIM_USE_LLM`'s default-off behavior (that's a cost-control feature flag, not
  in scope here) — though its silence on failure is worth a follow-up issue, noted below.
- No prompt *content* changes — this is a structural move, not a prompt-quality pass.

## Architecture

### 1. Prompt storage

Move prompt content out of the classifier/extractor classes into plain text files:

```
reclaim/llm/prompts/
├── __init__.py              # load_prompt(name) loader, cached
├── classifier/
│   ├── system_instruction.txt
│   └── user_template.txt    # {subject}/{from_address}/{snippet} placeholders (same .format() style used today)
└── extractor/
    ├── system_instruction.txt
    └── user_template.txt    # {today}/... placeholders per EXTRACTION_PROMPT today
```

- `load_prompt(category: str, name: str) -> str` reads
  `reclaim/llm/prompts/{category}/{name}.txt` relative to the package, cached via
  `functools.lru_cache` (file content doesn't change at runtime). `category` is `"classifier"` or
  `"extractor"`; `name` is `"system_instruction"` or `"user_template"`.
- `returnability_classifier.py`/`field_extractor.py` call `load_prompt(...)` instead of
  referencing `PROMPT_TEMPLATE`/`EXTRACTION_PROMPT` as class constants. The `.format(...)` call
  sites stay as they are today — only where the template string comes from changes.
- Response schemas (`CLASSIFIER_RESPONSE_SCHEMA`, the Pydantic models in `field_extractor.py`)
  **stay in Python** — they're validation logic, not natural-language content. Moving them into
  the prompts directory would just recreate the entanglement one level down.

### 2. Prompt versioning

Replace the manually-maintained `PROMPT_VERSION = "v1"` constant in `reclaim/utils/versioning.py`
with a hash computed from the loaded template content:

```python
def compute_prompt_version(*templates: str) -> str:
    """First 8 hex chars of SHA-256 over the concatenated template contents."""
    combined = "\x00".join(templates)
    return hashlib.sha256(combined.encode()).hexdigest()[:8]
```

`get_version_metadata()`/`FULL_VERSION` call this with the classifier's (or extractor's) loaded
system instruction + user template, so `prompt_version` always reflects what was *actually sent*,
not a string a human remembered (or forgot) to bump. `MODEL_NAME`/`MODEL_VERSION` stay manual
(they already match whatever `GEMINI_MODEL` is configured — tying them to `settings.GEMINI_MODEL`
directly is a small follow-up, not blocking this spec).

**Note:** `versioning.py` is currently dead code — nothing in the codebase calls
`get_version_metadata()` or `FULL_VERSION` today, despite its docstring's claim that this "must
be logged with every classification." This spec fixes the module's internal correctness (hash
reflects real template content instead of a hand-maintained string) but does not add new call
sites wiring it into `classifier.py`/`field_extractor.py`'s existing `log_event(...)` calls —
that's listed under Follow-ups, since it's a separate, additive change, not required for prompt
separation or the baseline gate to work.

### 3. Connector interface

```
reclaim/llm/
├── connector.py          # Protocol + normalized exceptions + get_connector() factory
├── gemini_connector.py   # Gemini implementation (replaces gemini.py's public surface)
└── retry.py              # unchanged shape, now talks only to the Protocol
```

`connector.py`:

```python
class LLMError(Exception):
    """Base for all normalized connector errors."""

class LLMTimeoutError(LLMError): ...
class LLMRateLimitedError(LLMError): ...
class LLMUnavailableError(LLMError): ...
class LLMConnectionError(LLMError): ...

class LLMConnector(Protocol):
    def generate(
        self,
        prompt: str,
        *,
        system_instruction: str | None,
        response_schema: dict | None,
        temperature: float,
        max_output_tokens: int,
    ) -> str:
        """Returns raw response text. Raises only the normalized exceptions
        above — never a provider SDK exception type."""

_CONNECTORS: dict[str, type[LLMConnector]] = {"gemini": GeminiConnector}

def get_connector() -> LLMConnector:
    provider = os.getenv("LLM_PROVIDER", "gemini")
    return _CONNECTORS[provider]()
```

`gemini_connector.py` absorbs `gemini.py`'s model-initialization logic (Vertex AI first, with the
`google.auth.default()` pre-check added today; `google-generativeai` fallback with
`GOOGLE_API_KEY`) as a private implementation detail of `GeminiConnector.generate()` — not a
module-level singleton function other code reaches into directly. It catches
`DeadlineExceeded` / `ServiceUnavailable` / `ResourceExhausted` / `InternalServerError` from
`google.api_core.exceptions` internally and re-raises as `LLMTimeoutError` /
`LLMUnavailableError` / `LLMRateLimitedError` / `LLMConnectionError` respectively — this is where
today's `retry.py` exception-translation logic (lines 83–98) moves to.

`retry.py::call_llm()` shrinks to: `get_connector().generate(...)`, wrapped in the existing
`tenacity` retry decorator, now retrying on the normalized exception types instead of
`(TimeoutError, ConnectionError, OSError)`. Zero `google.*` imports remain in `retry.py`.
`classifier.py`/`extractor.py` don't change at their call sites — they already only talk to
`call_llm()`.

### 4. Selection

One config value, `LLM_PROVIDER` (default `"gemini"`), consumed only by `get_connector()`'s dict
lookup. Adding a second provider later means writing one file
(`reclaim/llm/claude_connector.py`) implementing the same `Protocol` and adding one dict entry —
nothing in `prompts/`, `retry.py`, `classifier.py`, or `field_extractor.py` changes.

### 5. Baseline + diff gate

`tests/eval/run_evals.py` already produces a structured report (per-case pass/fail, failure
breakdown by eval name, totals) — it isn't compared against anything today. Two additions:

- **`tests/eval/baseline.json`** — checked-in snapshot of the last known-good report. Regenerated
  and committed deliberately when a swap is accepted, not on every run.
- **`tests/eval/compare_baseline.py`** — new script, same CLI shape as `run_evals.py`
  (`--tag`, `--judges`, `--url`), that runs the suite against whatever model/prompt config is
  currently active and diffs the result against `baseline.json`:
  - Overall pass-rate delta
  - Per-tag pass-rate delta (so a regression isolated to e.g. `amazon`-tagged cases doesn't hide
    inside a healthy overall average)
  - Per-eval-name failure-count delta (a new *kind* of failure stands out even if the total count
    looks stable)
  - Every case that passed on baseline and fails now, printed by `case_id`
  - Exit code non-zero if any case regresses (zero tolerance for new failures — "basically the
    same" means no regressions, not "average looks okay")

Swap workflow becomes:
```
1. Change GEMINI_MODEL (or LLM_PROVIDER) in .env
2. python tests/eval/compare_baseline.py --judges
3. Pass → review report, commit it as the new tests/eval/baseline.json, ship
4. Fail → fix prompt/config, or don't ship the swap
```

This mechanically catches today's incident: a dead model means every case fails at
`stage_reached: error`, which `compare_baseline.py` reports as a 100% regression rather than a
silent pass.

## Error Handling

- `GeminiConnector.generate()` is the only place Gemini SDK exceptions are caught; anything not
  explicitly mapped falls through as a bare `LLMError` (base class), so `retry.py` and callers
  always deal with a known, small exception surface regardless of provider.
- `load_prompt()` raises `FileNotFoundError` directly (no custom wrapper) if a prompt file is
  missing — this should only ever happen from a packaging/deploy mistake, and a clear stock
  Python error is more useful there than a custom exception type.
- `compare_baseline.py` treats a missing `baseline.json` as a hard error with a clear message
  ("no baseline — run once and commit `tests/eval/baseline.json` before comparing"), not an
  auto-generated baseline — a silently-created baseline could mask the exact kind of regression
  this tool exists to catch.

## Testing

- `reclaim/llm/prompts/__init__.py::load_prompt()` gets direct unit tests (missing file, cache
  behavior, content round-trip).
- `reclaim/utils/versioning.py::compute_prompt_version()` gets a unit test confirming the hash
  changes when template content changes and stays stable when it doesn't.
- `connector.py::get_connector()` gets a unit test for provider selection (default, explicit,
  unknown provider raises `KeyError` with a clear message naming valid options).
- `GeminiConnector`'s exception translation gets unit tests mirroring the existing ones removed
  from `retry.py` (each Vertex AI exception type maps to the correct normalized type).
- Existing classifier/extractor unit tests continue to pass unmodified — this refactor is
  internal to how the prompt string and connector are obtained, not what's sent or how
  classify()/extract() behave.
- `compare_baseline.py` is exercised manually per the Final Verification section below (it's an
  operational tool, not something with its own test suite in this pass — it calls the live API
  the same way `run_evals.py` already does, uncovered by unit tests today).

## Follow-ups (explicitly out of scope here)

- `RECLAIM_USE_LLM` defaulting to `false` and silently skipping LLM calls (rather than erroring
  or warning loudly) is a separate, real gap surfaced during this investigation — worth its own
  decision on whether local dev should fail loudly instead of silently defaulting.
- Tying `MODEL_NAME`/`MODEL_VERSION` in `versioning.py` directly to `settings.GEMINI_MODEL`
  instead of a manually-maintained parallel string.
- Wiring `versioning.py`'s (now-correct) version metadata into `classifier.py`/
  `field_extractor.py`'s actual `log_event(...)` calls — today it's computed but logged nowhere.
- A second connector implementation (Claude/OpenAI), if/when there's a proven need.
