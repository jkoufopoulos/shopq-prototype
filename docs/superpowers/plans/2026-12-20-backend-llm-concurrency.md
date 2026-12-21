# Backend LLM Concurrency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `process_email_batch()` process multiple emails' Gemini calls concurrently
(bounded by the already-scaffolded-but-unused `LLM_MAX_WORKERS` config), instead of
today's fully sequential one-call-at-a-time loop, so a large backfill's backend stage
finishes in a fraction of the time — without exceeding Vertex AI quota or silently
corrupting the in-memory budget/telemetry counters it touches per email.

**Architecture:** A bounded `ThreadPoolExecutor` inside `process_email_batch()`
replaces the sequential `for` loop, calling a small extracted per-email helper method.
Two pieces of shared in-memory state that helper touches on every call —
`reclaim/infrastructure/llm_budget.py`'s TTLCaches and
`reclaim/observability/telemetry.py`'s counters/latency lists — currently have zero
locking and must be made thread-safe first, since nothing in this codebase has ever
called them from more than one thread before. Latency telemetry around the actual
Gemini call is added as a near-zero-risk prerequisite so the speedup is measurable,
not assumed. Finally, the API route wraps the (now internally-parallel) batch call in
`run_in_executor` so the ASGI event loop isn't blocked for the batch's duration.

**Tech Stack:** Python, FastAPI, `concurrent.futures.ThreadPoolExecutor` (new pattern
for this codebase — confirmed via repo-wide search that no threading primitive beyond
one unrelated `threading.Lock()` exists anywhere in `reclaim/` today), `pytest` +
`pytest-asyncio` (already a dependency), `monkeypatch` (pytest built-in, the only
mocking mechanism this test suite currently uses).

## Global Constraints

- No new third-party dependencies — `concurrent.futures` and `threading` are stdlib;
  `unittest.mock.MagicMock` (also stdlib) is introduced in Task 3 for the one place
  monkeypatch alone isn't enough (faking a Gemini model's `.generate_content()`).
- Concurrency is bounded by `LLM_MAX_WORKERS` (`reclaim/config.py:37`, default 4,
  already env-overridable via `RECLAIM_LLM_MAX_WORKERS`/`SHOPQ_LLM_MAX_WORKERS`) —
  never unbounded.
- The classifier→extractor sequence stays sequential **per email** (the extractor
  only runs if the classifier says returnable) — concurrency is across emails, not
  within one email's two-call pipeline.
- `extract_from_email()` makes zero database calls (confirmed — no `database.py`
  module exists in `reclaim/infrastructure/`, and `CLAUDE.md`'s claim of a
  `@retry_on_db_lock()` decorator is stale/does not exist anywhere in this repo) — so
  there is no SQLite-locking concern to design around, only the two in-memory state
  modules named above.
- Test command: `PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest -q` (run from repo
  root — note `RECLAIM_USE_LLM=false` is the suite's default/ambient setting; any
  test that needs real classify()/extract() code paths exercised must explicitly
  `monkeypatch.setenv("RECLAIM_USE_LLM", "true")` for itself).
- Follow the existing test file's conventions (`reclaim/tests/test_extraction_pipeline.py`):
  class-based grouping (`class TestXxx:`), one `@pytest.fixture` per test class
  returning a fresh instance, plain `assert` statements, `monkeypatch` for env vars
  and patching.
- Commit after each task.

---

### Task 1: Thread-safe locking in `llm_budget.py`

**Files:**
- Modify: `reclaim/infrastructure/llm_budget.py`
- Create: `reclaim/tests/test_llm_budget.py`

**Interfaces:**
- No signature changes to `check_budget()`/`record_llm_call()` — same public API,
  now internally lock-guarded. Consumed as-is by Task 4's concurrent
  `process_email_batch()`.

- [ ] **Step 1: Write the failing test**

Create `reclaim/tests/test_llm_budget.py`:

```python
"""Thread-safety tests for in-memory LLM budget tracking."""

import threading

from reclaim.infrastructure.llm_budget import (
    _GLOBAL_KEY,
    _global_counter,
    _user_calls,
    record_llm_call,
)


def test_record_llm_call_is_thread_safe_under_concurrent_calls():
    """N threads each recording M calls for the same user must land on
    exactly N*M in both the per-user and global counters — no lost updates
    from the TTLCache's unsynchronized read-modify-write."""
    user_id = "concurrency-test-user"
    _user_calls.pop(user_id, None)
    _global_counter.pop(_GLOBAL_KEY, None)

    num_threads = 20
    calls_per_thread = 50

    def worker():
        for _ in range(calls_per_thread):
            record_llm_call(user_id, "classifier")

    threads = [threading.Thread(target=worker) for _ in range(num_threads)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    expected = num_threads * calls_per_thread
    assert _user_calls[user_id] == expected
    assert _global_counter[_GLOBAL_KEY] == expected
```

- [ ] **Step 2: Run to verify it is flaky/fails**

Run: `cd /Users/justinkoufopoulos/Projects/shopq-prototype/.worktrees/backend-llm-concurrency && PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/test_llm_budget.py -v`

Expected: FAILS, or passes inconsistently across repeated runs (a lost-update race is
timing-dependent — if it passes once, run it 5-10 times in a loop to catch the race;
document whichever you observe in your report). The assertion `_user_calls[user_id] ==
expected` is what a race drops below.

- [ ] **Step 3: Add the lock**

In `reclaim/infrastructure/llm_budget.py`, find:

```python
from __future__ import annotations

from typing import NamedTuple

from cachetools import TTLCache
```

Replace with:

```python
from __future__ import annotations

import threading
from typing import NamedTuple

from cachetools import TTLCache
```

Find:

```python
_user_calls: TTLCache[str, int] = TTLCache(maxsize=10000, ttl=_DAY_SECONDS)
_global_counter: TTLCache[str, int] = TTLCache(maxsize=1, ttl=_DAY_SECONDS)
_GLOBAL_KEY = "__global__"
```

Replace with:

```python
_user_calls: TTLCache[str, int] = TTLCache(maxsize=10000, ttl=_DAY_SECONDS)
_global_counter: TTLCache[str, int] = TTLCache(maxsize=1, ttl=_DAY_SECONDS)
_GLOBAL_KEY = "__global__"

# Guards all reads/writes to the two TTLCaches above. Needed once
# process_email_batch() calls check_budget()/record_llm_call() from
# multiple worker threads concurrently — TTLCache.get()-then-set() is a
# classic read-modify-write race without this.
_lock = threading.Lock()
```

Find:

```python
    user_calls = _user_calls.get(user_id, 0)
    global_calls = _global_counter.get(_GLOBAL_KEY, 0)

    if user_calls >= user_limit:
```

Replace with:

```python
    with _lock:
        user_calls = _user_calls.get(user_id, 0)
        global_calls = _global_counter.get(_GLOBAL_KEY, 0)

    if user_calls >= user_limit:
```

Find:

```python
    # Increment user counter
    _user_calls[user_id] = _user_calls.get(user_id, 0) + 1

    # Increment global counter
    _global_counter[_GLOBAL_KEY] = _global_counter.get(_GLOBAL_KEY, 0) + 1

    counter(f"llm.budget.call.{call_type}")
    logger.debug("Recorded LLM call: user=%s, type=%s", user_id, call_type)
```

Replace with:

```python
    with _lock:
        # Increment user counter
        _user_calls[user_id] = _user_calls.get(user_id, 0) + 1

        # Increment global counter
        _global_counter[_GLOBAL_KEY] = _global_counter.get(_GLOBAL_KEY, 0) + 1

    counter(f"llm.budget.call.{call_type}")
    logger.debug("Recorded LLM call: user=%s, type=%s", user_id, call_type)
```

- [ ] **Step 4: Run to verify it passes, repeatedly**

Run (repeat 5-10 times to confirm the race is actually gone, not just not hit this
time): `cd /Users/justinkoufopoulos/Projects/shopq-prototype/.worktrees/backend-llm-concurrency && PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/test_llm_budget.py -v`

Expected: PASS, consistently across repeated runs.

- [ ] **Step 5: Commit**

```bash
git add reclaim/infrastructure/llm_budget.py reclaim/tests/test_llm_budget.py
git commit -m "fix: make llm_budget's in-memory counters thread-safe

Needed before process_email_batch() can call check_budget()/
record_llm_call() from multiple worker threads concurrently — the
TTLCache read-modify-write was a lost-update race with no lock."
```

---

### Task 2: Thread-safe locking in `telemetry.py`

**Files:**
- Modify: `reclaim/observability/telemetry.py`
- Create: `reclaim/tests/test_telemetry.py`

**Interfaces:**
- No signature changes to `counter()`/`time_block()` — same public API, now
  internally lock-guarded. Consumed as-is by Task 3 (new `time_block()` call site)
  and Task 4's concurrent `process_email_batch()` (via `extract_from_email()`'s
  existing `counter()` calls).

- [ ] **Step 1: Write the failing test**

Create `reclaim/tests/test_telemetry.py`:

```python
"""Thread-safety tests for in-memory telemetry counters."""

import threading

from reclaim.observability.telemetry import _COUNTERS, counter


def test_counter_is_thread_safe_under_concurrent_increments():
    """N threads each incrementing the same counter M times must land on
    exactly N*M — no lost updates from an unsynchronized read-modify-write
    on a plain dict."""
    name = "test.concurrency.counter"
    _COUNTERS.pop(name, None)

    num_threads = 20
    increments_per_thread = 50

    def worker():
        for _ in range(increments_per_thread):
            counter(name)

    threads = [threading.Thread(target=worker) for _ in range(num_threads)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert _COUNTERS[name] == num_threads * increments_per_thread
```

- [ ] **Step 2: Run to verify it is flaky/fails**

Run: `cd /Users/justinkoufopoulos/Projects/shopq-prototype/.worktrees/backend-llm-concurrency && PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/test_telemetry.py -v`

Expected: FAILS, or passes inconsistently across repeated runs — same lost-update
race as Task 1, this time on a plain `dict` instead of a `TTLCache`.

- [ ] **Step 3: Add the lock**

In `reclaim/observability/telemetry.py`, find:

```python
_COUNTERS: dict[str, int] = {}
_LATENCIES: dict[str, list[float]] = {}
```

Replace with:

```python
_COUNTERS: dict[str, int] = {}
_LATENCIES: dict[str, list[float]] = {}
# Guards both dicts above. Needed once process_email_batch() calls
# counter()/time_block() from multiple worker threads concurrently —
# read-modify-write on a plain dict is not atomic across threads.
_lock = threading.Lock()
```

Find:

```python
def counter(name: str, increment: int = 1) -> int:
    """
    Increment an in-memory counter and emit a debug log.

    Side Effects:
        - Modifies _COUNTERS dict (in-memory state)
        - Writes to logger (debug level)
    """
    value = _COUNTERS.get(name, 0) + increment
    _COUNTERS[name] = value
    logger.debug("counter=%s value=%s", name, value)
    return value
```

Replace with:

```python
def counter(name: str, increment: int = 1) -> int:
    """
    Increment an in-memory counter and emit a debug log.

    Side Effects:
        - Modifies _COUNTERS dict (in-memory state)
        - Writes to logger (debug level)
    """
    with _lock:
        value = _COUNTERS.get(name, 0) + increment
        _COUNTERS[name] = value
    logger.debug("counter=%s value=%s", name, value)
    return value
```

Find:

```python
        elapsed = time.perf_counter() - start
        normalized = _normalize_latency_name(metric_name)
        logger.debug("timing=%s seconds=%.6f", normalized, elapsed)

        # Record latency for percentile tracking
        if normalized not in _LATENCIES:
            _LATENCIES[normalized] = []
        _LATENCIES[normalized].append(elapsed)
```

Replace with:

```python
        elapsed = time.perf_counter() - start
        normalized = _normalize_latency_name(metric_name)
        logger.debug("timing=%s seconds=%.6f", normalized, elapsed)

        # Record latency for percentile tracking
        with _lock:
            if normalized not in _LATENCIES:
                _LATENCIES[normalized] = []
            _LATENCIES[normalized].append(elapsed)
```

Also add the import. Find:

```python
import contextlib
import logging
import time
from collections.abc import Iterator
from typing import Any
```

Replace with:

```python
import contextlib
import logging
import threading
import time
from collections.abc import Iterator
from typing import Any
```

- [ ] **Step 4: Run to verify it passes, repeatedly**

Run (repeat 5-10 times): `cd /Users/justinkoufopoulos/Projects/shopq-prototype/.worktrees/backend-llm-concurrency && PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/test_telemetry.py -v`

Expected: PASS, consistently.

- [ ] **Step 5: Commit**

```bash
git add reclaim/observability/telemetry.py reclaim/tests/test_telemetry.py
git commit -m "fix: make telemetry's in-memory counters/latencies thread-safe

Same lost-update race as llm_budget.py, on the _COUNTERS and
_LATENCIES dicts — needed before concurrent email processing calls
counter()/time_block() from multiple worker threads."
```

---

### Task 3: LLM call latency telemetry

**Files:**
- Modify: `reclaim/llm/retry.py`
- Create: `reclaim/tests/test_llm_retry.py`

**Interfaces:**
- Produces: `get_latency_stats(f"{counter_prefix}.llm_call")` now returns non-zero
  `count` after any `call_llm()` invocation — gives the before/after evidence needed
  to validate Task 4's speedup empirically, and nothing downstream depends on this
  beyond observability (no consumer code changes required).

- [ ] **Step 1: Write the failing test**

Create `reclaim/tests/test_llm_retry.py`:

```python
"""Tests for LLM call latency telemetry."""

from unittest.mock import MagicMock

import reclaim.llm.retry as retry_module
from reclaim.observability.telemetry import get_latency_stats, reset_latencies


def test_call_llm_records_latency_under_counter_prefix(monkeypatch):
    """call_llm() must record a latency sample under '{counter_prefix}.llm_call'
    so classifier/extractor timing can be measured and compared before/after
    the Task 4 concurrency change."""
    reset_latencies()

    fake_response = MagicMock()
    fake_response.text = '{"ok": true}'
    fake_model = MagicMock()
    fake_model.generate_content.return_value = fake_response

    monkeypatch.setattr(
        retry_module, "get_gemini_model_with_options", lambda **kwargs: fake_model
    )

    retry_module.call_llm("a test prompt", counter_prefix="test_stage")

    stats = get_latency_stats("test_stage.llm_call")
    assert stats["count"] == 1
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd /Users/justinkoufopoulos/Projects/shopq-prototype/.worktrees/backend-llm-concurrency && PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/test_llm_retry.py -v`

Expected: FAIL — `stats["count"] == 0`, since nothing wraps the Gemini call in
`time_block()` yet.

- [ ] **Step 3: Wrap the call**

In `reclaim/llm/retry.py`, find:

```python
from reclaim.observability.logging import get_logger
from reclaim.observability.telemetry import counter
```

Replace with:

```python
from reclaim.observability.logging import get_logger
from reclaim.observability.telemetry import counter, time_block
```

Find:

```python
    try:
        response = model.generate_content(prompt, generation_config=generation_config)
        return response.text
    except DeadlineExceeded as e:
```

Replace with:

```python
    try:
        with time_block(f"{counter_prefix}.llm_call"):
            response = model.generate_content(prompt, generation_config=generation_config)
        return response.text
    except DeadlineExceeded as e:
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd /Users/justinkoufopoulos/Projects/shopq-prototype/.worktrees/backend-llm-concurrency && PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/test_llm_retry.py -v`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add reclaim/llm/retry.py reclaim/tests/test_llm_retry.py
git commit -m "feat: record LLM call latency, keyed by counter_prefix

Wraps the actual model.generate_content() call in time_block() so
classifier/extractor timing is measurable via get_latency_stats() —
needed to prove the Task 4 concurrency change actually helps, rather
than assuming it."
```

---

### Task 4: Bounded concurrency in `process_email_batch()`

**Files:**
- Modify: `reclaim/returns/extractor.py`
- Modify: `reclaim/tests/test_extraction_pipeline.py`

**Interfaces:**
- Consumes: `LLM_MAX_WORKERS` (`reclaim/config.py`, Global Constraints).
- Produces: `ReturnableReceiptExtractor._process_one_email(user_id: str, email:
  dict[str, Any]) -> ExtractionResult` — a new private method, extracted from the
  former inline loop body, with identical error-handling behavior. `process_email_batch()`'s
  public signature and return shape (`list[ExtractionResult]`, same order as input
  `emails`) are unchanged — this is purely an internal orchestration change.

- [ ] **Step 1: Write the failing tests**

In `reclaim/tests/test_extraction_pipeline.py`, add near the top (with the other
imports):

```python
import threading
import time
```

**Important — `process_email_batch()`'s return values flow through
`_deduplicate_results()` before the method returns (`extractor.py:621`), which does
`r.success` / `r.card` on every element unconditionally (`extractor.py:659-660`). The
fake stand-ins below must therefore be real `ExtractionResult(success=False, ...)`
instances, not bare strings — a bare string crashes with
`AttributeError: 'str' object has no attribute 'success'` before the method even
returns.** This means `ExtractionStage` needs importing too. Find:

```python
from reclaim.returns.extractor import ExtractionResult, ReturnableReceiptExtractor
```

Replace with:

```python
from reclaim.returns.extractor import ExtractionResult, ExtractionStage, ReturnableReceiptExtractor
```

Then add a new test class, after `TestBatchProcessing` (i.e. after the existing
`test_batch_with_mixed_emails` test, before the `TestCancellationDetection` section):

```python
# =============================================================================
# Batch Concurrency Tests
# =============================================================================


class TestBatchConcurrency:
    """Test that process_email_batch() runs per-email work concurrently,
    bounded by LLM_MAX_WORKERS, while still preserving input order in the
    returned results."""

    @pytest.fixture
    def extractor(self):
        return ReturnableReceiptExtractor()

    def test_preserves_input_order_under_variable_delay(self, extractor, monkeypatch):
        """Emails that finish out of order internally must still come back
        in input order. _process_one_email is monkeypatched directly so
        this test exercises only the orchestration logic (ThreadPoolExecutor
        + result collection), not the classifier/extractor business logic,
        which is already covered elsewhere in this file. Each fake result is
        a real ExtractionResult(success=False, ...) — not a bare value —
        so it safely short-circuits process_email_batch()'s dedup/cancellation
        tail (_deduplicate_results() returns results unchanged when none of
        them are successful, rather than crashing on a non-ExtractionResult)."""
        emails = [{"id": f"msg_{i}"} for i in range(6)]
        call_log = []
        lock = threading.Lock()

        def fake_process_one(user_id, email):
            idx = int(email["id"].split("_")[1])
            # Earlier-indexed emails sleep longer, so they'd finish LAST in
            # wall-clock time if the implementation didn't preserve order.
            time.sleep(0.02 * (len(emails) - idx))
            with lock:
                call_log.append(idx)
            return ExtractionResult(
                success=False,
                rejection_reason=email["id"],
                stage_reached=ExtractionStage.ERROR,
            )

        monkeypatch.setattr(extractor, "_process_one_email", fake_process_one)

        results = extractor.process_email_batch("test_user", emails)

        assert [r.rejection_reason for r in results] == [e["id"] for e in emails], (
            "Results must preserve input order despite out-of-order completion"
        )
        assert call_log != sorted(call_log), (
            "Sanity check: calls must genuinely complete out of order, "
            "otherwise this test doesn't actually exercise the ordering guarantee"
        )

    def test_respects_max_workers_concurrency_bound(self, extractor, monkeypatch):
        """Observed concurrent in-flight calls must never exceed
        LLM_MAX_WORKERS, and must exceed 1 (otherwise this is accidentally
        still fully sequential)."""
        from reclaim.config import LLM_MAX_WORKERS

        emails = [{"id": f"msg_{i}"} for i in range(LLM_MAX_WORKERS * 3)]
        lock = threading.Lock()
        state = {"in_flight": 0, "max_observed": 0}

        def fake_process_one(user_id, email):
            with lock:
                state["in_flight"] += 1
                state["max_observed"] = max(state["max_observed"], state["in_flight"])
            time.sleep(0.02)
            with lock:
                state["in_flight"] -= 1
            return ExtractionResult(
                success=False,
                rejection_reason=email["id"],
                stage_reached=ExtractionStage.ERROR,
            )

        monkeypatch.setattr(extractor, "_process_one_email", fake_process_one)

        extractor.process_email_batch("test_user", emails)

        assert state["max_observed"] <= LLM_MAX_WORKERS, (
            f"Observed {state['max_observed']} concurrent calls, "
            f"expected no more than LLM_MAX_WORKERS={LLM_MAX_WORKERS}"
        )
        assert state["max_observed"] > 1, (
            "Sanity check: calls should actually overlap, not run fully sequentially"
        )
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd /Users/justinkoufopoulos/Projects/shopq-prototype/.worktrees/backend-llm-concurrency && PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/test_extraction_pipeline.py::TestBatchConcurrency -v`

Expected: FAIL on both — `AttributeError` (no `_process_one_email` to monkeypatch
yet), or once that's stubbed in, failures on the order/concurrency assertions against
the still-sequential loop.

- [ ] **Step 3: Implement the concurrency**

In `reclaim/returns/extractor.py`, find:

```python
import re
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import yaml

from reclaim.config import PIPELINE_MIN_BODY_CHARS
```

Replace with (inserting `ThreadPoolExecutor` into the existing stdlib `from`-import
group in alphabetical position, not just appended, to keep ruff's import sort happy):

```python
import re
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import yaml

from reclaim.config import LLM_MAX_WORKERS, PIPELINE_MIN_BODY_CHARS
```

Find:

```python
    def process_email_batch(
        self,
        user_id: str,
        emails: list[dict[str, Any]],
    ) -> list[ExtractionResult]:
        """
        Process a batch of emails and deduplicate results.

        Args:
            user_id: User who owns these emails
            emails: List of email dicts with keys:
                    - id: Gmail message ID
                    - from: Sender address
                    - subject: Subject line
                    - body: Body text
                    - body_html: Optional HTML body (fallback when body is empty)
                    - received_at: Optional datetime

        Returns:
            List of ExtractionResult for each email (deduplicated)
        """
        results = []

        for email in emails:
            try:
                result = self.extract_from_email(
                    user_id=user_id,
                    email_id=email["id"],
                    from_address=email.get("from", ""),
                    subject=email.get("subject", ""),
                    body=email.get("body", ""),
                    received_at=email.get("received_at"),
                    body_html=email.get("body_html"),
                )
                results.append(result)

            except Exception as e:
                logger.error("Failed to process email %s: %s", email.get("id"), e)
                counter("returns.extraction.error")
                # Create error result
                results.append(
                    ExtractionResult(
                        success=False,
                        rejection_reason=f"error:{str(e)[:100]}",
                        stage_reached=ExtractionStage.ERROR,
                    )
                )
```

Replace with:

```python
    def _process_one_email(
        self,
        user_id: str,
        email: dict[str, Any],
    ) -> ExtractionResult:
        """
        Process a single email, converting any exception into a failed
        ExtractionResult rather than propagating it. Extracted from the
        former inline loop body in process_email_batch() so it can be
        submitted to a thread pool, one call per email.
        """
        try:
            return self.extract_from_email(
                user_id=user_id,
                email_id=email["id"],
                from_address=email.get("from", ""),
                subject=email.get("subject", ""),
                body=email.get("body", ""),
                received_at=email.get("received_at"),
                body_html=email.get("body_html"),
            )
        except Exception as e:
            logger.error("Failed to process email %s: %s", email.get("id"), e)
            counter("returns.extraction.error")
            return ExtractionResult(
                success=False,
                rejection_reason=f"error:{str(e)[:100]}",
                stage_reached=ExtractionStage.ERROR,
            )

    def process_email_batch(
        self,
        user_id: str,
        emails: list[dict[str, Any]],
    ) -> list[ExtractionResult]:
        """
        Process a batch of emails and deduplicate results.

        Runs each email's classify-then-extract pipeline concurrently,
        bounded by LLM_MAX_WORKERS — the classifier/extractor sequence stays
        sequential *within* one email (extractor only runs if the classifier
        says returnable), but multiple emails' pipelines run in parallel
        across worker threads.

        Args:
            user_id: User who owns these emails
            emails: List of email dicts with keys:
                    - id: Gmail message ID
                    - from: Sender address
                    - subject: Subject line
                    - body: Body text
                    - body_html: Optional HTML body (fallback when body is empty)
                    - received_at: Optional datetime

        Returns:
            List of ExtractionResult for each email (deduplicated), in the
            same order as the input `emails` list regardless of which
            worker finishes first.
        """
        with ThreadPoolExecutor(max_workers=LLM_MAX_WORKERS) as executor:
            results = list(
                executor.map(
                    lambda email: self._process_one_email(user_id, email),
                    emails,
                )
            )
```

- [ ] **Step 4: Run to verify everything passes**

Run full file, repeated a few times to catch any residual flakiness:
`cd /Users/justinkoufopoulos/Projects/shopq-prototype/.worktrees/backend-llm-concurrency && PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/test_extraction_pipeline.py -v`

Expected: PASS — including the pre-existing `test_batch_with_mixed_emails` (confirms
no behavior change for the existing regression case) and both new
`TestBatchConcurrency` tests.

- [ ] **Step 5: Commit**

```bash
git add reclaim/returns/extractor.py reclaim/tests/test_extraction_pipeline.py
git commit -m "feat: process emails concurrently in process_email_batch()

Replaces the sequential per-email loop with a ThreadPoolExecutor
bounded by LLM_MAX_WORKERS (previously defined but never used). This
is the primary fix for slow large-inbox scans — ~500-550 sequential
Gemini round-trips for a 1300-email backfill was the dominant
bottleneck, not Gmail API pacing or model choice. Requires Tasks 1-2
(thread-safe llm_budget/telemetry) to be safe under real concurrent
load."
```

---

### Task 5: Non-blocking event loop in the API route

**Files:**
- Modify: `reclaim/api/routes/extract.py`

**Interfaces:**
- No change to the route's request/response shape or behavior — purely an execution
  detail (runs the now-internally-concurrent `process_email_batch()` in a worker
  thread instead of blocking the ASGI event loop directly).

- [ ] **Step 1: Make the change**

In `reclaim/api/routes/extract.py`, find:

```python
import time
from datetime import datetime
from typing import Any
```

Replace with:

```python
import asyncio
import time
from datetime import datetime
from typing import Any
```

Find:

```python
        extractor = ReturnableReceiptExtractor()
        results = extractor.process_email_batch(user_id, emails)
```

Replace with:

```python
        extractor = ReturnableReceiptExtractor()
        loop = asyncio.get_running_loop()
        results = await loop.run_in_executor(
            None, extractor.process_email_batch, user_id, emails
        )
```

- [ ] **Step 2: Run the full backend test suite to confirm no regression**

Run: `cd /Users/justinkoufopoulos/Projects/shopq-prototype/.worktrees/backend-llm-concurrency && PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest -q`

Expected: PASS, same pass count as before this task (this change has no new
automated test of its own — see note below — so this step is purely a regression
check).

**Note on test scope:** no new test file is added for this task. There is no existing
test harness in this repo for FastAPI route handlers (no `TestClient`/`AsyncClient`
usage found anywhere in `reclaim/tests/`), and fabricating one here would mean
guessing at `AuthenticatedUser`/`ExtractRequest` construction details not already
established by an existing pattern. `run_in_executor` is a well-established Python
idiom whose correctness doesn't hinge on this specific call site; the actual
`process_email_batch()` logic it wraps is already covered by Task 4's tests. The
overarching plan's own Verification section (manual end-to-end check: run a real
150-500 email batch and watch for `ResourceExhausted` errors, compare before/after
wall-clock time via the Task 3 telemetry) is what validates this change in practice.
If a route-level test harness gets built later for other reasons, add a test here
then — not invented from scratch in this task.

- [ ] **Step 3: Commit**

```bash
git add reclaim/api/routes/extract.py
git commit -m "perf: don't block the ASGI event loop during batch extraction

process_email_batch() is synchronous (now internally concurrent via
Task 4's ThreadPoolExecutor) but was called directly inside an async
route handler, blocking the event loop for the full batch duration.
Wrapping it in run_in_executor lets other requests be served
concurrently while a large batch processes."
```

---

## Final verification

- [ ] Run the full backend suite one more time: `cd /Users/justinkoufopoulos/Projects/shopq-prototype/.worktrees/backend-llm-concurrency && PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest -q` — expect all tests green, including the five new/modified files above.
- [ ] Run it again 2-3 more times back to back to catch any residual thread-timing flakiness in the new concurrency tests before considering this done.
- [ ] Manually run a real batch (150-500 synthetic/sanitized emails) through `/api/extract` with concurrency enabled, watching logs for `ResourceExhausted` (429) — if seen, lower `LLM_MAX_WORKERS` via env var, no code change needed. Compare before/after batch wall-clock time using the new `get_latency_stats("classifier.llm_call")`/`get_latency_stats("extractor.llm_call")` (Task 3) to confirm the concurrency change (Task 4) actually reduced total time, not just per-call latency.
