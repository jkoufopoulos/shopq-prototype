# LLM Connector / Prompt Separation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Separate prompt content, model-connector plumbing, and quality verification
into independent, swappable units, so a future Gemini version bump (or a second
provider) is a config change plus a mechanical pass/fail check — not a silent
regression like the one that prompted this work.

**Architecture:** Prompts move from Python string constants into plain-text files
under `reclaim/llm/prompts/`, loaded through a small cached `load_prompt()`. The
Gemini-specific model/exception plumbing in `reclaim/llm/gemini.py` + `retry.py`
is replaced by a `Protocol`-based `LLMConnector` interface
(`reclaim/llm/connector.py`) with a single `GeminiConnector` implementation
(`reclaim/llm/gemini_connector.py`); `retry.py` shrinks to retrying on four
normalized exception types instead of importing Vertex AI exceptions directly.
A new `tests/eval/compare_baseline.py` diffs a fresh eval run against a checked-in
`baseline.json` so a swap's quality impact is a pass/fail check, not a vibe check.

**Tech Stack:** Python 3.14, FastAPI backend, pytest, `tenacity` for retry,
`vertexai`/`google-generativeai` SDKs (via the new connector), existing
`tests/eval/` synthetic-eval harness (httpx-based).

## Global Constraints

- Follow `CLAUDE.md`'s module import convention: always `from reclaim.*` imports.
- No prompt *content* changes — every `.txt` file created in this plan must
  contain the exact text currently hardcoded in `returnability_classifier.py` /
  `field_extractor.py`, copied verbatim. This plan is a structural move only.
- No second connector implementation (Claude/OpenAI) — only `GeminiConnector`.
- No change to `RECLAIM_USE_LLM`'s default-off behavior.
- Existing classifier/extractor/pipeline tests in
  `reclaim/tests/test_extraction_pipeline.py` must continue to pass unmodified
  at the end of every task — this refactor changes *how* prompts/models are
  obtained, not what gets sent or how `classify()`/`extract()` behave.
- Full design reference: `docs/superpowers/specs/2026-12-20-llm-connector-prompt-separation-design.md`

---

### Task 1: Prompt loader infrastructure

**Files:**
- Create: `reclaim/llm/prompts/__init__.py`
- Create: `reclaim/tests/test_prompts.py`

**Interfaces:**
- Produces: `load_prompt(category: str, name: str) -> str` — reads
  `reclaim/llm/prompts/{category}/{name}.txt`, cached via `lru_cache`. Consumed
  by Task 2 (classifier) and Task 3 (extractor).

- [ ] **Step 1: Write the failing tests**

Create `reclaim/tests/test_prompts.py`:

```python
"""Tests for the prompt loader."""

from __future__ import annotations

import pytest

from reclaim.llm.prompts import _PROMPTS_DIR, load_prompt


@pytest.fixture
def fixture_prompt():
    """Write a real prompt file under a throwaway category; clean up after."""
    category_dir = _PROMPTS_DIR / "_test_fixture"
    category_dir.mkdir(exist_ok=True)
    path = category_dir / "sample.txt"
    path.write_text("original content", encoding="utf-8")
    load_prompt.cache_clear()
    yield path
    load_prompt.cache_clear()
    path.unlink(missing_ok=True)
    category_dir.rmdir()


def test_load_prompt_reads_file_content(fixture_prompt):
    assert load_prompt("_test_fixture", "sample") == "original content"


def test_load_prompt_missing_file_raises():
    with pytest.raises(FileNotFoundError):
        load_prompt("_does_not_exist", "also_missing")


def test_load_prompt_caches_and_does_not_reread(fixture_prompt):
    first = load_prompt("_test_fixture", "sample")
    fixture_prompt.write_text("changed content", encoding="utf-8")
    second = load_prompt("_test_fixture", "sample")
    assert first == second == "original content"
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `PYTHONPATH=. uv run pytest reclaim/tests/test_prompts.py -v`
Expected: FAIL — `ModuleNotFoundError: No module named 'reclaim.llm.prompts'`.

- [ ] **Step 3: Implement the loader**

Create `reclaim/llm/prompts/__init__.py`:

```python
"""
Prompt loader — single source of truth for LLM prompt content.

Prompts live as plain-text files under reclaim/llm/prompts/<category>/<name>.txt
so prompt changes show up as content diffs in review, separate from the
business logic (classifier.py, field_extractor.py) that sends them.
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

_PROMPTS_DIR = Path(__file__).parent


@lru_cache(maxsize=None)
def load_prompt(category: str, name: str) -> str:
    """
    Load a prompt's text content.

    Args:
        category: Subdirectory under reclaim/llm/prompts/ (e.g. "classifier").
        name: File stem under that subdirectory (e.g. "system_instruction").

    Returns:
        The file's full text content.

    Raises:
        FileNotFoundError: If no such prompt file exists.
    """
    path = _PROMPTS_DIR / category / f"{name}.txt"
    return path.read_text(encoding="utf-8")
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `PYTHONPATH=. uv run pytest reclaim/tests/test_prompts.py -v`
Expected: PASS — all three tests green.

- [ ] **Step 5: Commit**

```bash
git add reclaim/llm/prompts/__init__.py reclaim/tests/test_prompts.py
git commit -m "feat: add cached prompt-file loader (load_prompt)

First piece of separating prompt content from business logic — reads
plain-text files under reclaim/llm/prompts/<category>/<name>.txt
instead of Python string constants, so prompt changes show up as
content diffs in review."
```

---

### Task 2: Migrate classifier prompts to files

**Files:**
- Create: `reclaim/llm/prompts/classifier/system_instruction.txt`
- Create: `reclaim/llm/prompts/classifier/user_template.txt`
- Modify: `reclaim/returns/returnability_classifier.py`

**Interfaces:**
- Consumes: `load_prompt()` (Task 1).
- Produces: `returnability_classifier.py` no longer defines
  `CLASSIFIER_SYSTEM_INSTRUCTION` or `PROMPT_TEMPLATE` — callers of
  `ReturnabilityClassifier.classify()` are unaffected (same public interface).

- [ ] **Step 1: Create the classifier's system-instruction prompt file**

Create `reclaim/llm/prompts/classifier/system_instruction.txt` with exactly
this content (copied verbatim from `CLASSIFIER_SYSTEM_INSTRUCTION` in
`returnability_classifier.py`, no leading/trailing changes):

```
You classify email receipts and confirmations.

Your task: determine whether an email represents a RETURNABLE PHYSICAL PRODUCT purchase.

## RETURNABLE (is_returnable=true, receipt_type="product_order")
Physical products with shipping or delivery: clothing, electronics, furniture, appliances, toys, accessories. Store pickup orders for physical goods. Items that come in a box or package you could send back.

## NOT RETURNABLE

Groceries and perishables (receipt_type="service"):
- Grocery orders from any retailer: Whole Foods, Amazon Fresh, Instacart, Walmart Grocery, Target groceries
- Food delivery: DoorDash, Grubhub, Uber Eats, Postmates
- Meal kits: HelloFresh, Blue Apron, Factor, Home Chef
- Perishable items: flowers, plants, fresh food, prepared meals
- Consumable health/nutrition products: protein shakes, protein bars, supplements, vitamins — these are perishable even when shipped by retailers like Amazon

Cancelled or refunded orders (receipt_type="service"):
- Emails containing "cancelled", "cancellation", or "item cancelled" — nothing to return
- Pre-orders cancelled before shipping
- Refund confirmations for cancelled items

Return processing emails (receipt_type="service"):
- "Your return is approved", "return has been processed"
- Emails from return services: Happy Returns, Returnly, Loop
- Refund confirmations — outgoing, not incoming products

Warranty and protection plans (receipt_type="service"):
- Extended warranties: Asurion, Allstate, SquareTrade
- Protection plans, care plans, insurance add-ons — service contracts, not physical products

Services (receipt_type="service"):
- Rides: Uber, Lyft
- Haircuts, cleaning, repairs, professional services

Subscriptions (receipt_type="subscription"):
- Streaming: Netflix, Spotify, Hulu
- Software subscriptions: Adobe, Microsoft 365
- Gym memberships, news subscriptions

Digital goods (receipt_type="digital"):
- Ebooks, audiobooks, video games (Steam, PlayStation Store)
- In-app purchases, gift cards, software licenses

Donations (receipt_type="donation"):
- Charity contributions, crowdfunding (Kickstarter, GoFundMe), tips

Tickets (receipt_type="ticket"):
- Concert/event tickets, airline tickets, movie tickets (separate refund policies)

Bills (receipt_type="bill"):
- Utility bills, insurance payments, phone bills

## Few-shot examples

Email:
Subject: Your Amazon.com order of Bose QuietComfort 45 Headphones
From: auto-confirm@amazon.com
Snippet: Your order has been placed. Estimated delivery: Jan 15. Order #112-3456789-0123456.

Classification:
{"reason": "Physical electronics product with shipping", "is_returnable": true, "confidence": 0.95, "receipt_type": "product_order"}

Email:
Subject: Your Amazon Fresh order has been delivered
From: no-reply@amazon.com
Snippet: Your grocery delivery is at your door. Bananas, milk, chicken breast, and 5 other items.

Classification:
{"reason": "Grocery delivery is perishable", "is_returnable": false, "confidence": 0.95, "receipt_type": "service"}

Email:
Subject: Your Spotify Premium receipt
From: no-reply@spotify.com
Snippet: Thanks for your payment. Your monthly Spotify Premium subscription renewed for $10.99.

Classification:
{"reason": "Streaming music subscription renewal", "is_returnable": false, "confidence": 0.95, "receipt_type": "subscription"}

Email:
Subject: Your order has been cancelled
From: auto-confirm@amazon.com
Snippet: We've cancelled your order #112-9862455-9195428 as requested. A refund of $45.99 will be issued.

Classification:
{"reason": "Cancelled order, nothing to return", "is_returnable": false, "confidence": 0.95, "receipt_type": "service"}

Email:
Subject: Your Allstate Protection Plan
From: noreply@squaretrade.com
Snippet: Thank you for purchasing the 3-Year Protection Plan for your laptop. Your plan ID is SQ-88291.

Classification:
{"reason": "Protection plan is a service contract", "is_returnable": false, "confidence": 0.95, "receipt_type": "service"}

## Output format
Write the reason field first — explain your reasoning before giving the classification.
```

Note: the file must NOT have a trailing newline beyond what a normal text
editor adds (a single trailing `\n` is fine — `str.format()` on the loaded
text is unaffected either way since there's no trailing placeholder).

- [ ] **Step 2: Create the classifier's user-template prompt file**

Create `reclaim/llm/prompts/classifier/user_template.txt`:

```
Subject: {subject}
From: {from_address}
Snippet: {snippet}
```

- [ ] **Step 3: Switch `returnability_classifier.py` to load from files**

In `reclaim/returns/returnability_classifier.py`, find:

```python
from reclaim.infrastructure.settings import GEMINI_MODEL
from reclaim.observability.logging import get_logger
from reclaim.observability.telemetry import counter, log_event
from reclaim.utils.redaction import redact_subject
```

Replace with:

```python
from reclaim.infrastructure.settings import GEMINI_MODEL
from reclaim.llm.prompts import load_prompt
from reclaim.observability.logging import get_logger
from reclaim.observability.telemetry import counter, log_event
from reclaim.utils.redaction import redact_subject
```

Next, find the entire `CLASSIFIER_SYSTEM_INSTRUCTION` constant block — from
the comment right before it through its closing `"""` (everything between
`CLASSIFIER_RESPONSE_SCHEMA`'s closing `}` and `class ReturnabilityClassifier:`).
It starts with:

```python
# System instruction — cached by Gemini, reduces per-call latency.
CLASSIFIER_SYSTEM_INSTRUCTION = """You classify email receipts and confirmations.
```

and ends with:

```python
## Output format
Write the reason field first — explain your reasoning before giving the classification."""
```

Delete that entire block (comment line through closing `"""`) — its content
now lives in `reclaim/llm/prompts/classifier/system_instruction.txt` from
Step 1. The file should go directly from `CLASSIFIER_RESPONSE_SCHEMA`'s
closing `}` to `class ReturnabilityClassifier:` (keep the two blank lines
between them that were already there).

Next, find:

```python
    # User message template — only the per-email data
    PROMPT_TEMPLATE = """Subject: {subject}
From: {from_address}
Snippet: {snippet}"""

    def __init__(self):
```

Replace with:

```python
    def __init__(self):
```

Next, find:

```python
            response_text = self._call_llm_with_retry(
                prompt,
                system_instruction=CLASSIFIER_SYSTEM_INSTRUCTION,
                response_schema=CLASSIFIER_RESPONSE_SCHEMA,
            )
```

Replace with:

```python
            response_text = self._call_llm_with_retry(
                prompt,
                system_instruction=load_prompt("classifier", "system_instruction"),
                response_schema=CLASSIFIER_RESPONSE_SCHEMA,
            )
```

Finally, find:

```python
        return self.PROMPT_TEMPLATE.format(
            subject=subject,
            from_address=from_address,
            snippet=snippet,
        )
```

Replace with:

```python
        return load_prompt("classifier", "user_template").format(
            subject=subject,
            from_address=from_address,
            snippet=snippet,
        )
```

- [ ] **Step 4: Run existing classifier tests to verify nothing broke**

Run: `PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/test_extraction_pipeline.py -k TestReturnabilityClassifier -v`
Expected: PASS — all `TestReturnabilityClassifier` tests still green (they
test `_sanitize()` and the LLM-disabled path, not the removed constants
directly, so they're unaffected by where the prompt text now lives).

- [ ] **Step 5: Add a test confirming the classifier actually reaches the loaded prompt file**

In `reclaim/tests/test_extraction_pipeline.py`, inside `TestReturnabilityClassifier`,
add:

```python
    def test_build_prompt_uses_loaded_template(self, classifier):
        """_build_prompt() should produce output driven by the file-loaded
        template, not a removed class constant."""
        prompt = classifier._build_prompt(
            from_address="orders@nike.com",
            subject="Your order shipped",
            snippet="Air Max 90 is on its way",
        )
        assert "Subject: Your order shipped" in prompt
        assert "From: orders@nike.com" in prompt
        assert "Snippet: Air Max 90 is on its way" in prompt
```

Run: `PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/test_extraction_pipeline.py -k TestReturnabilityClassifier -v`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add reclaim/llm/prompts/classifier reclaim/returns/returnability_classifier.py reclaim/tests/test_extraction_pipeline.py
git commit -m "refactor: move classifier prompts to reclaim/llm/prompts/classifier/

Prompt content (system instruction + user template) was hardcoded as
class/module string constants mixed into classification business
logic. Moved to plain-text files loaded via load_prompt() — prompt
changes now show up as content diffs in review instead of buried in
Python code diffs. No behavior change."
```

---

### Task 3: Migrate extractor prompts to files

**Files:**
- Create: `reclaim/llm/prompts/extractor/system_instruction.txt`
- Create: `reclaim/llm/prompts/extractor/user_template.txt`
- Modify: `reclaim/returns/field_extractor.py`

**Interfaces:**
- Consumes: `load_prompt()` (Task 1).
- Produces: `field_extractor.py` no longer defines `EXTRACTOR_SYSTEM_INSTRUCTION`
  or `EXTRACTION_PROMPT` — callers of `ReturnFieldExtractor.extract()` are
  unaffected.

- [ ] **Step 1: Create the extractor's system-instruction prompt file**

Create `reclaim/llm/prompts/extractor/system_instruction.txt` with exactly
this content (copied verbatim from `EXTRACTOR_SYSTEM_INSTRUCTION`):

```
You extract structured purchase details from order/shipping emails.

## Fields to extract

1. merchant_name: The retailer or store name (e.g., "Amazon", "Target", "Nike").
2. item_summary: The actual product names purchased, comma-separated. Extract specific product names from the email body. Do not use generic phrases like "your package" or "some of the items". Include all items if multiple are listed. null if no specific product name can be found.
3. order_number: Order or confirmation number. null if not visible in the email.
4. amount: Total purchase amount as a number (no currency symbol). null if not stated.
5. currency: Currency code. Default "USD" if not specified.
6. order_date: Date the order was placed, YYYY-MM-DD format. null if not stated.
7. delivery_date: Expected or actual delivery date, YYYY-MM-DD format. null if not stated.
8. explicit_return_by: Return deadline date, YYYY-MM-DD format. Only if the email states a specific return-by date. null otherwise.
9. return_window_days: Number of days for returns if mentioned (e.g., 30 for "30-day returns"). null if not stated.
10. return_policy_quote: Verbatim quote from the email mentioning return policy. Copy the exact text. null if no return info exists.

## Few-shot examples

Email:
Date this email was sent: 2025-01-10
Subject: Your Nike.com Order Confirmation
From: nikeonline@nike.com
Body:
Thanks for your order! Order #C02849371 placed on January 10, 2025.
Nike Air Max 90 - Men's Size 10 - White/Black — $130.00
Estimated delivery: January 16, 2025
Free returns within 30 days of delivery. Start a return at nike.com/returns.

Extraction:
{"merchant_name": "Nike", "item_summary": "Nike Air Max 90 - Men's Size 10 - White/Black", "order_number": "C02849371", "amount": 130.00, "currency": "USD", "order_date": "2025-01-10", "delivery_date": "2025-01-16", "explicit_return_by": null, "return_window_days": 30, "return_policy_quote": "Free returns within 30 days of delivery."}

Email:
Date this email was sent: 2025-02-05
Subject: Your package has been delivered
From: delivery-notification@amazon.com
Body:
Your package was delivered today at 2:15 PM. It was left at your front door.
Items in this shipment: 1 package

Extraction:
{"merchant_name": "Amazon", "item_summary": null, "order_number": null, "amount": null, "currency": "USD", "order_date": null, "delivery_date": "2025-02-05", "explicit_return_by": null, "return_window_days": null, "return_policy_quote": null}

## Output format
Extract all available fields. Use null for any field not found in the email.
```

- [ ] **Step 2: Create the extractor's user-template prompt file**

Create `reclaim/llm/prompts/extractor/user_template.txt`:

```
Date this email was sent: {today}
Subject: {subject}
From: {from_address}
Body:
{body}
```

- [ ] **Step 3: Switch `field_extractor.py` to load from files**

In `reclaim/returns/field_extractor.py`, find:

```python
from reclaim.observability.logging import get_logger
from reclaim.observability.telemetry import counter, log_event
from reclaim.returns.models import ReturnConfidence
from reclaim.returns.types import ExtractedFields
from reclaim.utils.redaction import redact_pii, redact_subject
```

Replace with:

```python
from reclaim.llm.prompts import load_prompt
from reclaim.observability.logging import get_logger
from reclaim.observability.telemetry import counter, log_event
from reclaim.returns.models import ReturnConfidence
from reclaim.returns.types import ExtractedFields
from reclaim.utils.redaction import redact_pii, redact_subject
```

Next, find the entire `EXTRACTOR_SYSTEM_INSTRUCTION` block — from its
preceding comment through its closing `"""` (everything between
`EXTRACTOR_RESPONSE_SCHEMA`'s closing `}` and `class ReturnFieldExtractor:`):

```python
# System instruction — cached by Gemini, reduces per-call latency.
EXTRACTOR_SYSTEM_INSTRUCTION = """You extract structured purchase details from order/shipping emails.
```

through:

```python
## Output format
Extract all available fields. Use null for any field not found in the email."""
```

Delete that entire block — content now lives in
`reclaim/llm/prompts/extractor/system_instruction.txt`. The file should go
directly from `EXTRACTOR_RESPONSE_SCHEMA`'s closing `}` to
`class ReturnFieldExtractor:` (keep the existing two blank lines between them).

Next, find:

```python
    # User message template — only per-email data
    EXTRACTION_PROMPT = """Date this email was sent: {today}
Subject: {subject}
From: {from_address}
Body:
{body}"""

    def __init__(self, merchant_rules: dict | None = None):
```

Replace with:

```python
    def __init__(self, merchant_rules: dict | None = None):
```

Next, find:

```python
        prompt = self.EXTRACTION_PROMPT.format(
            today=context_date.strftime("%Y-%m-%d"),
            subject=self._sanitize(subject, 200),
            from_address=self._sanitize(from_address, 100),
            body=self._sanitize(body_redacted, PIPELINE_BODY_TRUNCATION),
        )
```

Replace with:

```python
        prompt = load_prompt("extractor", "user_template").format(
            today=context_date.strftime("%Y-%m-%d"),
            subject=self._sanitize(subject, 200),
            from_address=self._sanitize(from_address, 100),
            body=self._sanitize(body_redacted, PIPELINE_BODY_TRUNCATION),
        )
```

Finally, find:

```python
        response_text = self._call_llm_with_retry(
            prompt,
            system_instruction=EXTRACTOR_SYSTEM_INSTRUCTION,
            response_schema=EXTRACTOR_RESPONSE_SCHEMA,
        )
```

Replace with:

```python
        response_text = self._call_llm_with_retry(
            prompt,
            system_instruction=load_prompt("extractor", "system_instruction"),
            response_schema=EXTRACTOR_RESPONSE_SCHEMA,
        )
```

- [ ] **Step 4: Run existing extractor tests to verify nothing broke**

Run: `PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/test_extraction_pipeline.py -k TestReturnFieldExtractor -v`
Expected: PASS.

- [ ] **Step 5: Add a test confirming the extractor reaches the loaded prompt file**

In `reclaim/tests/test_extraction_pipeline.py`, inside `TestReturnFieldExtractor`,
add:

```python
    def test_extract_with_llm_prompt_uses_loaded_template(self, extractor, monkeypatch):
        """_extract_with_llm()'s prompt should be built from the file-loaded
        template, not a removed class constant."""
        captured = {}

        def fake_call_llm_with_retry(prompt, system_instruction=None, response_schema=None):
            captured["prompt"] = prompt
            captured["system_instruction"] = system_instruction
            return '{"merchant_name": "Nike", "item_summary": "shoes"}'

        monkeypatch.setattr(extractor, "_call_llm_with_retry", fake_call_llm_with_retry)

        extractor._extract_with_llm(
            from_address="orders@nike.com",
            subject="Your order shipped",
            body="Thanks for your order",
        )

        assert "Subject: Your order shipped" in captured["prompt"]
        assert "From: orders@nike.com" in captured["prompt"]
        assert "extract structured purchase details" in captured["system_instruction"]
```

Run: `PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/test_extraction_pipeline.py -k TestReturnFieldExtractor -v`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add reclaim/llm/prompts/extractor reclaim/returns/field_extractor.py reclaim/tests/test_extraction_pipeline.py
git commit -m "refactor: move extractor prompts to reclaim/llm/prompts/extractor/

Same move as the classifier in the prior commit — EXTRACTOR_SYSTEM_INSTRUCTION
and EXTRACTION_PROMPT were hardcoded string constants mixed into
extraction business logic. No behavior change."
```

---

### Task 4: Content-derived prompt versioning

**Files:**
- Modify: `reclaim/utils/versioning.py`
- Create: `reclaim/tests/test_versioning.py`

**Interfaces:**
- Produces: `compute_prompt_version(*templates: str) -> str` (pure, exported).
  `get_version_metadata()`/`FULL_VERSION`'s `prompt_version` field now reflects
  real template content instead of a hand-maintained string.

- [ ] **Step 1: Write the failing tests**

Create `reclaim/tests/test_versioning.py`:

```python
"""Tests for content-derived prompt versioning."""

from __future__ import annotations

from reclaim.utils.versioning import compute_prompt_version


def test_compute_prompt_version_is_deterministic():
    v1 = compute_prompt_version("system instruction text", "user template text")
    v2 = compute_prompt_version("system instruction text", "user template text")
    assert v1 == v2


def test_compute_prompt_version_changes_with_content():
    v1 = compute_prompt_version("system instruction text", "user template text")
    v2 = compute_prompt_version("CHANGED system instruction", "user template text")
    assert v1 != v2


def test_compute_prompt_version_is_short_hex():
    version = compute_prompt_version("anything")
    assert len(version) == 8
    assert all(c in "0123456789abcdef" for c in version)


def test_compute_prompt_version_distinguishes_argument_boundaries():
    """"ab" + "c" must hash differently from "a" + "bc" — a naive
    concatenation (template_a + template_b) would collide here."""
    v1 = compute_prompt_version("ab", "c")
    v2 = compute_prompt_version("a", "bc")
    assert v1 != v2
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `PYTHONPATH=. uv run pytest reclaim/tests/test_versioning.py -v`
Expected: FAIL — `ImportError: cannot import name 'compute_prompt_version'`.

- [ ] **Step 3: Implement `compute_prompt_version()` and wire it into the module**

In `reclaim/utils/versioning.py`, find:

```python
from __future__ import annotations

# Model Configuration
# These should match the actual Gemini model being used in production
MODEL_NAME = "gemini-2.0-flash"
MODEL_VERSION = "2.0"

# Prompt Version
# Increment this whenever classifier prompts change in a way that could
# affect classification decisions (not just formatting/comments)
PROMPT_VERSION = "v1"

# Combined version string for logging
FULL_VERSION = f"{MODEL_NAME}/{MODEL_VERSION}/prompt-{PROMPT_VERSION}"


def get_version_metadata() -> dict[str, str]:
    """
    Get version metadata dict for logging.

    Returns:
        Dict with model_name, model_version, prompt_version fields
        matching ClassificationContract schema.
    """
    return {
        "model_name": MODEL_NAME,
        "model_version": MODEL_VERSION,
        "prompt_version": PROMPT_VERSION,
    }


def format_version_string() -> str:
    """
    Format version as human-readable string.

    Returns:
        Version string like "gemini-2.0-flash/2.0/prompt-v1"
    """
    return FULL_VERSION
```

Replace with:

```python
from __future__ import annotations

import hashlib

# Model Configuration
# These should match the actual Gemini model being used in production
MODEL_NAME = "gemini-2.0-flash"
MODEL_VERSION = "2.0"


def compute_prompt_version(*templates: str) -> str:
    """
    Compute a short, content-derived version string for a set of prompt
    templates (e.g. a system instruction + a user template).

    Replaces a manually-maintained version string — which can silently
    drift from the prompt text it's supposed to describe — with a hash
    of what was actually loaded, so prompt_version always reflects what
    was actually sent to the model.

    Uses a NUL separator between templates (rather than plain
    concatenation) so "ab"+"c" and "a"+"bc" don't collide.

    Args:
        *templates: One or more prompt template strings, in a stable order.

    Returns:
        First 8 hex characters of the SHA-256 hash of the templates.
    """
    combined = "\x00".join(templates)
    return hashlib.sha256(combined.encode("utf-8")).hexdigest()[:8]


def get_version_metadata(*prompt_templates: str) -> dict[str, str]:
    """
    Get version metadata dict for logging.

    Args:
        *prompt_templates: The prompt template(s) actually used for this
            classification/extraction (e.g. system instruction + user
            template), in a stable order. Required to compute
            prompt_version — there is no meaningful default.

    Returns:
        Dict with model_name, model_version, prompt_version fields
        matching ClassificationContract schema.
    """
    return {
        "model_name": MODEL_NAME,
        "model_version": MODEL_VERSION,
        "prompt_version": compute_prompt_version(*prompt_templates),
    }


def format_version_string(*prompt_templates: str) -> str:
    """
    Format version as human-readable string.

    Args:
        *prompt_templates: Same as get_version_metadata().

    Returns:
        Version string like "gemini-2.0-flash/2.0/prompt-a1b2c3d4"
    """
    prompt_version = compute_prompt_version(*prompt_templates)
    return f"{MODEL_NAME}/{MODEL_VERSION}/prompt-{prompt_version}"
```

Note: `get_version_metadata()`/`format_version_string()` change signature
(now require the prompt templates as arguments) because there is no longer
a static `PROMPT_VERSION` to default to — and per the spec, nothing in the
codebase calls these today, so there are no call sites to update.

- [ ] **Step 4: Run tests to verify they pass**

Run: `PYTHONPATH=. uv run pytest reclaim/tests/test_versioning.py -v`
Expected: PASS — all four tests green.

- [ ] **Step 5: Run the full backend suite to confirm no other breakage**

Run: `PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/ -v`
Expected: PASS — `versioning.py` has no existing callers (confirmed via
`grep -rn "get_version_metadata\|FULL_VERSION" reclaim/` returning nothing
outside this file), so no other test should be affected.

- [ ] **Step 6: Commit**

```bash
git add reclaim/utils/versioning.py reclaim/tests/test_versioning.py
git commit -m "fix: derive prompt_version from actual template content, not a manual string

PROMPT_VERSION was a hand-maintained constant that could (and would)
silently drift from the real prompt text — nothing enforced that
someone bumped it when returnability_classifier.py's prompts changed.
compute_prompt_version() hashes the templates that were actually
loaded instead."
```

---

### Task 5: Connector protocol and normalized exceptions

**Files:**
- Create: `reclaim/llm/connector.py`
- Create: `reclaim/tests/test_llm_connector.py`

**Interfaces:**
- Produces: `LLMError`, `LLMTimeoutError`, `LLMRateLimitedError`,
  `LLMUnavailableError`, `LLMConnectionError` (exception hierarchy),
  `LLMConnector` (Protocol), `get_connector() -> LLMConnector`,
  `clear_connector_cache()`. Consumed by Task 6 (`GeminiConnector` implements
  the Protocol) and Task 7 (`retry.py` calls `get_connector()`).

- [ ] **Step 1: Write the failing tests**

Create `reclaim/tests/test_llm_connector.py`:

```python
"""Tests for the LLM connector selection/caching logic."""

from __future__ import annotations

import pytest

from reclaim.llm import connector as connector_module
from reclaim.llm.connector import clear_connector_cache, get_connector


@pytest.fixture(autouse=True)
def _clear_cache():
    """Every test starts from a clean connector cache."""
    clear_connector_cache()
    yield
    clear_connector_cache()


def test_default_provider_is_gemini(monkeypatch):
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    conn = get_connector()
    assert type(conn).__name__ == "GeminiConnector"


def test_explicit_gemini_provider(monkeypatch):
    monkeypatch.setenv("LLM_PROVIDER", "gemini")
    conn = get_connector()
    assert type(conn).__name__ == "GeminiConnector"


def test_unknown_provider_raises_key_error_naming_valid_options(monkeypatch):
    monkeypatch.setenv("LLM_PROVIDER", "not-a-real-provider")
    with pytest.raises(KeyError, match="gemini"):
        get_connector()


def test_get_connector_is_cached_across_calls(monkeypatch):
    """Repeated calls must return the SAME instance — this is what lets a
    connector's internal model cache (CODE-011's original optimization)
    actually persist across classify()/extract() calls."""
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    first = get_connector()
    second = get_connector()
    assert first is second


def test_clear_connector_cache_forces_a_new_instance(monkeypatch):
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    first = get_connector()
    clear_connector_cache()
    second = get_connector()
    assert first is not second
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `PYTHONPATH=. uv run pytest reclaim/tests/test_llm_connector.py -v`
Expected: FAIL — `ModuleNotFoundError: No module named 'reclaim.llm.connector'`.

- [ ] **Step 3: Implement the connector interface**

Create `reclaim/llm/connector.py`:

```python
"""
LLM connector interface — the seam a model or provider swap goes through.

Business logic (returnability_classifier.py, field_extractor.py) and the
shared retry wrapper (retry.py) talk only to this Protocol, never to a
provider SDK directly, so swapping Gemini versions — or adding a second
provider later — doesn't touch anything except this module and one new
<provider>_connector.py file.
"""

from __future__ import annotations

import os
from functools import lru_cache
from typing import Protocol


class LLMError(Exception):
    """Base for all normalized connector errors."""


class LLMTimeoutError(LLMError):
    """The provider took too long to respond. Retryable."""


class LLMRateLimitedError(LLMError):
    """The provider rejected the request as rate-limited. Retryable."""


class LLMUnavailableError(LLMError):
    """The provider's service is temporarily unavailable. Retryable."""


class LLMConnectionError(LLMError):
    """A connection-level failure talking to the provider. Retryable."""


class LLMConnector(Protocol):
    """A provider-specific way to send a prompt and get text back."""

    def generate(
        self,
        prompt: str,
        *,
        system_instruction: str | None,
        response_schema: dict | None,
        temperature: float,
        max_output_tokens: int,
    ) -> str:
        """Send a prompt, return the raw response text.

        Raises only the normalized exceptions above — never a provider
        SDK exception type.
        """
        ...


def _build_gemini_connector() -> LLMConnector:
    # Deferred import: gemini_connector.py imports LLMError etc. from this
    # module, so importing it at module level here would be circular.
    from reclaim.llm.gemini_connector import GeminiConnector

    return GeminiConnector()


_CONNECTOR_BUILDERS = {
    "gemini": _build_gemini_connector,
}


@lru_cache(maxsize=None)
def get_connector() -> LLMConnector:
    """
    Get the configured LLM connector (singleton per provider).

    Cached so repeated calls (every classify()/extract() call) reuse the
    same connector instance instead of re-initializing a model client each
    time — the same optimization the old get_gemini_model() @lru_cache
    singleton provided (CODE-011).

    Raises:
        KeyError: If LLM_PROVIDER names a provider with no registered
            connector.
    """
    provider = os.getenv("LLM_PROVIDER", "gemini")
    try:
        builder = _CONNECTOR_BUILDERS[provider]
    except KeyError:
        raise KeyError(
            f"Unknown LLM_PROVIDER '{provider}'. Valid options: "
            f"{sorted(_CONNECTOR_BUILDERS)}"
        ) from None
    return builder()


def clear_connector_cache() -> None:
    """Clear the cached connector. Useful for testing or reconfiguration."""
    get_connector.cache_clear()
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `PYTHONPATH=. uv run pytest reclaim/tests/test_llm_connector.py -v`
Expected: FAIL at this point still — `test_default_provider_is_gemini` and
friends need `GeminiConnector` to exist (Task 6). Confirm the failure is
specifically `ModuleNotFoundError: No module named 'reclaim.llm.gemini_connector'`,
not anything else — that's the expected, correct failure mode before Task 6.

- [ ] **Step 5: Commit**

```bash
git add reclaim/llm/connector.py reclaim/tests/test_llm_connector.py
git commit -m "feat: add LLMConnector protocol and normalized exception types

The seam a model/provider swap goes through. get_connector() is
cached (preserving the old get_gemini_model() singleton optimization)
and raises KeyError naming valid providers on an unrecognized
LLM_PROVIDER. GeminiConnector (next commit) is the only registered
implementation; test_llm_connector.py's provider-selection tests
won't fully pass until it exists."
```

---

### Task 6: GeminiConnector implementation

**Files:**
- Create: `reclaim/llm/gemini_connector.py`
- Create: `reclaim/tests/test_gemini_connector.py`
- Delete: `reclaim/llm/gemini.py`

**Interfaces:**
- Consumes: `LLMError`/`LLMTimeoutError`/`LLMRateLimitedError`/
  `LLMUnavailableError`/`LLMConnectionError` (Task 5).
- Produces: `GeminiConnector` implementing `LLMConnector`. Consumed by
  `connector.py`'s `_build_gemini_connector()` (Task 5) and Task 7 (`retry.py`).

- [ ] **Step 1: Write the failing tests**

Create `reclaim/tests/test_gemini_connector.py`:

```python
"""Tests for GeminiConnector: exception translation and backend fallback."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

from reclaim.llm.connector import (
    LLMConnectionError,
    LLMRateLimitedError,
    LLMTimeoutError,
    LLMUnavailableError,
)
from reclaim.llm.gemini_connector import GeminiConnector


def _fake_model(response_text: str = '{"ok": true}'):
    model = MagicMock()
    model.generate_content.return_value = MagicMock(text=response_text)
    return model


def _fake_model_raising(exc: Exception):
    model = MagicMock()
    model.generate_content.side_effect = exc
    return model


class TestExceptionTranslation:
    """Each Vertex AI SDK exception must map to the correct normalized type —
    callers (retry.py) must never see a google.api_core exception directly."""

    def test_deadline_exceeded_becomes_timeout(self, monkeypatch):
        from google.api_core.exceptions import DeadlineExceeded

        connector = GeminiConnector()
        monkeypatch.setattr(
            connector, "_get_model", lambda system_instruction: _fake_model_raising(DeadlineExceeded("too slow"))
        )
        with pytest.raises(LLMTimeoutError):
            connector.generate("prompt", system_instruction=None, response_schema=None,
                                temperature=0.1, max_output_tokens=1024)

    def test_service_unavailable_becomes_unavailable(self, monkeypatch):
        from google.api_core.exceptions import ServiceUnavailable

        connector = GeminiConnector()
        monkeypatch.setattr(
            connector, "_get_model", lambda system_instruction: _fake_model_raising(ServiceUnavailable("down"))
        )
        with pytest.raises(LLMUnavailableError):
            connector.generate("prompt", system_instruction=None, response_schema=None,
                                temperature=0.1, max_output_tokens=1024)

    def test_resource_exhausted_becomes_rate_limited(self, monkeypatch):
        from google.api_core.exceptions import ResourceExhausted

        connector = GeminiConnector()
        monkeypatch.setattr(
            connector, "_get_model", lambda system_instruction: _fake_model_raising(ResourceExhausted("429"))
        )
        with pytest.raises(LLMRateLimitedError):
            connector.generate("prompt", system_instruction=None, response_schema=None,
                                temperature=0.1, max_output_tokens=1024)

    def test_internal_server_error_becomes_connection_error(self, monkeypatch):
        from google.api_core.exceptions import InternalServerError

        connector = GeminiConnector()
        monkeypatch.setattr(
            connector, "_get_model", lambda system_instruction: _fake_model_raising(InternalServerError("500"))
        )
        with pytest.raises(LLMConnectionError):
            connector.generate("prompt", system_instruction=None, response_schema=None,
                                temperature=0.1, max_output_tokens=1024)

    def test_successful_call_returns_response_text(self, monkeypatch):
        connector = GeminiConnector()
        monkeypatch.setattr(connector, "_get_model", lambda system_instruction: _fake_model('{"ok": true}'))
        result = connector.generate("prompt", system_instruction=None, response_schema=None,
                                     temperature=0.1, max_output_tokens=1024)
        assert result == '{"ok": true}'


class TestBackendFallback:
    """Vertex AI (service-account auth) is tried first; google-generativeai
    (API key) is the local-dev fallback when Vertex credentials aren't
    available. This must be detected eagerly (google.auth.default()), not
    discovered only on the first real generate_content() call."""

    def test_uses_vertex_when_credentials_available(self, monkeypatch):
        import google.auth

        monkeypatch.setattr(google.auth, "default", lambda: (MagicMock(), "project"))
        monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "test-project")

        import vertexai

        monkeypatch.setattr(vertexai, "init", lambda **kwargs: None)

        fake_vertex_model = MagicMock()
        monkeypatch.setattr(
            "vertexai.generative_models.GenerativeModel", lambda *a, **k: fake_vertex_model
        )

        connector = GeminiConnector()
        model = connector._get_model(system_instruction=None)

        assert model is fake_vertex_model
        assert connector._backend == "vertexai"

    def test_falls_back_to_genai_when_vertex_credentials_unavailable(self, monkeypatch):
        import google.auth

        def raise_default_credentials_error():
            raise google.auth.exceptions.DefaultCredentialsError("no ADC")

        monkeypatch.setattr(google.auth, "default", raise_default_credentials_error)
        monkeypatch.setenv("GOOGLE_API_KEY", "fake-key-for-test")

        import google.generativeai as genai

        fake_genai_model = MagicMock()
        monkeypatch.setattr(genai, "configure", lambda **kwargs: None)
        monkeypatch.setattr(genai, "GenerativeModel", lambda *a, **k: fake_genai_model)

        connector = GeminiConnector()
        model = connector._get_model(system_instruction=None)

        assert model is fake_genai_model
        assert connector._backend == "genai"

    def test_raises_llm_error_when_neither_backend_available(self, monkeypatch):
        import google.auth

        def raise_default_credentials_error():
            raise google.auth.exceptions.DefaultCredentialsError("no ADC")

        monkeypatch.setattr(google.auth, "default", raise_default_credentials_error)
        monkeypatch.delenv("GOOGLE_API_KEY", raising=False)

        from reclaim.llm.connector import LLMError

        connector = GeminiConnector()
        with pytest.raises(LLMError):
            connector._get_model(system_instruction=None)


class TestConcurrentModelInit:
    """reclaim.returns.extractor's ThreadPoolExecutor (backend-llm-concurrency)
    calls classify()/extract() — and therefore _get_model() — from multiple
    worker threads at once. The first request for a given system_instruction
    must initialize exactly one model, not one per racing thread."""

    def test_concurrent_calls_for_same_system_instruction_init_once(self, monkeypatch):
        import threading
        import time

        connector = GeminiConnector()
        init_call_count = {"n": 0}

        def slow_init(system_instruction):
            # Simulate real initialization taking long enough for two
            # threads to race on the check-then-set without the lock.
            time.sleep(0.05)
            init_call_count["n"] += 1
            return _fake_model()

        monkeypatch.setattr(connector, "_init_model", slow_init)

        threads = [
            threading.Thread(target=connector._get_model, args=("shared instruction",))
            for _ in range(8)
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert init_call_count["n"] == 1
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `PYTHONPATH=. uv run pytest reclaim/tests/test_gemini_connector.py -v`
Expected: FAIL — `ModuleNotFoundError: No module named 'reclaim.llm.gemini_connector'`.

- [ ] **Step 3: Delete the old module**

```bash
git rm reclaim/llm/gemini.py
```

- [ ] **Step 4: Implement `GeminiConnector`**

Create `reclaim/llm/gemini_connector.py`:

```python
"""
Gemini implementation of LLMConnector.

Tries Vertex AI first (production/Cloud Run — service-account auth via
Application Default Credentials). Falls back to google-generativeai with
GOOGLE_API_KEY (local dev without GCP credentials).

Absorbs what used to be reclaim/llm/gemini.py's module-level singleton
functions as private instance methods — initialization and the Vertex AI ->
google-generativeai exception translation are now encapsulated here instead
of spread across a shared singleton other modules reached into directly.
"""

from __future__ import annotations

import os
import threading

from reclaim.infrastructure.settings import GEMINI_LOCATION, GEMINI_MODEL, GOOGLE_CLOUD_PROJECT
from reclaim.llm.connector import (
    LLMConnectionError,
    LLMError,
    LLMRateLimitedError,
    LLMTimeoutError,
    LLMUnavailableError,
)
from reclaim.observability.logging import get_logger

logger = get_logger(__name__)


class GeminiConnector:
    """LLMConnector implementation backed by Vertex AI or google-generativeai.

    get_connector() caches one GeminiConnector instance process-wide, and
    the backend-llm-concurrency work made classify()/extract() — and
    therefore call_llm() — callable from multiple ThreadPoolExecutor
    worker threads at once (bounded by LLM_MAX_WORKERS). _get_model() is
    the only method with mutable shared state, so it's the only one that
    needs a lock.
    """

    def __init__(self) -> None:
        self._backend: str | None = None
        self._model_cache: dict[str | None, object] = {}
        self._model_cache_lock = threading.Lock()

    def _get_model(self, system_instruction: str | None):
        """Return a cached model instance for this system_instruction,
        initializing one if this is the first request for it. System
        instructions are per-model-instance in the Gemini API, so each
        distinct system_instruction gets its own cached model; None (no
        system instruction) is cached under its own key too.

        Thread-safe: multiple worker threads calling this concurrently for
        the same (new) system_instruction would otherwise race on the
        check-then-set below, each paying the cost of _init_model() and
        the last writer silently winning. The lock makes initialization
        happen once; cache hits don't need to hold it, but Python dict
        reads/writes are already atomic under the GIL, and the rare
        redundant init on an uncontended path isn't worth two code paths
        here — correctness over micro-optimization."""
        with self._model_cache_lock:
            if system_instruction not in self._model_cache:
                self._model_cache[system_instruction] = self._init_model(system_instruction)
            return self._model_cache[system_instruction]

    def _init_model(self, system_instruction: str | None):
        # Read env vars fresh (settings.py may have stale values if loaded
        # before dotenv).
        project = os.getenv("GOOGLE_CLOUD_PROJECT") or GOOGLE_CLOUD_PROJECT
        location = os.getenv("GEMINI_LOCATION", "") or GEMINI_LOCATION or "us-central1"

        vertex_error: Exception | None = None
        try:
            import google.auth
            import vertexai
            from vertexai.generative_models import GenerativeModel

            if not project:
                raise LLMError("GOOGLE_CLOUD_PROJECT not set")

            # vertexai.init()/GenerativeModel() construction succeeds even
            # with no usable credentials — the SDK is lazy and only talks
            # to Google on the first generate_content() call. Resolving
            # ADC here catches a missing service account / gcloud login
            # immediately, so local dev without GCP credentials actually
            # falls through to the google-generativeai branch below.
            google.auth.default()

            vertexai.init(project=project, location=location)
            kwargs = {"system_instruction": system_instruction} if system_instruction else {}
            model = GenerativeModel(GEMINI_MODEL, **kwargs)
            self._backend = "vertexai"

            logger.info(
                "Initialized Gemini model (Vertex AI): project=%s, location=%s, model=%s",
                project, location, GEMINI_MODEL,
            )
            return model

        except ImportError:
            logger.info("Vertex AI SDK not installed, trying google-generativeai fallback")
        except Exception as e:
            vertex_error = e
            logger.info("Vertex AI unavailable (%s), trying google-generativeai fallback", e)

        try:
            import google.generativeai as genai

            api_key = os.getenv("GOOGLE_API_KEY")
            if not api_key:
                raise LLMError(
                    "Neither Vertex AI nor GOOGLE_API_KEY available. "
                    f"Vertex AI error: {vertex_error}. "
                    "Set up `gcloud auth application-default login` or set GOOGLE_API_KEY."
                )

            genai.configure(api_key=api_key)
            kwargs = {"system_instruction": system_instruction} if system_instruction else {}
            model = genai.GenerativeModel(GEMINI_MODEL, **kwargs)
            self._backend = "genai"

            logger.info("Initialized Gemini model (google-generativeai): model=%s", GEMINI_MODEL)
            return model

        except ImportError as e:
            raise LLMError(
                "No Gemini SDK available. Install google-cloud-aiplatform or google-generativeai."
            ) from e
        except LLMError:
            raise
        except Exception as e:
            logger.error("Failed to initialize Gemini model: %s", e)
            raise LLMError(f"Failed to initialize Gemini: {e}") from e

    def generate(
        self,
        prompt: str,
        *,
        system_instruction: str | None,
        response_schema: dict | None,
        temperature: float,
        max_output_tokens: int,
    ) -> str:
        from google.api_core.exceptions import (
            DeadlineExceeded,
            InternalServerError,
            ResourceExhausted,
            ServiceUnavailable,
        )

        model = self._get_model(system_instruction)

        generation_config = {
            "temperature": temperature,
            "max_output_tokens": max_output_tokens,
        }
        # Request JSON output when a response schema is provided. We
        # intentionally omit response_schema from generation_config because
        # the Vertex AI SDK requires protobuf Schema objects (not raw
        # dicts), and the enum types vary across SDK versions. The prompt
        # already specifies the JSON format, and callers have their own
        # JSON parsing fallbacks.
        if response_schema is not None:
            generation_config["response_mime_type"] = "application/json"

        try:
            response = model.generate_content(prompt, generation_config=generation_config)
            return response.text
        except DeadlineExceeded as e:
            raise LLMTimeoutError(str(e)) from e
        except ServiceUnavailable as e:
            raise LLMUnavailableError(str(e)) from e
        except ResourceExhausted as e:
            raise LLMRateLimitedError(str(e)) from e
        except InternalServerError as e:
            raise LLMConnectionError(str(e)) from e
        except Exception as e:
            raise LLMError(str(e)) from e
```

- [ ] **Step 5: Run the new connector tests to verify they pass**

Run: `PYTHONPATH=. uv run pytest reclaim/tests/test_gemini_connector.py -v`
Expected: PASS — all `TestExceptionTranslation`, `TestBackendFallback`, and
`TestConcurrentModelInit` tests green.

- [ ] **Step 6: Run Task 5's connector tests to verify they now fully pass**

Run: `PYTHONPATH=. uv run pytest reclaim/tests/test_llm_connector.py -v`
Expected: PASS — `GeminiConnector` now exists, so provider selection works end to end.

- [ ] **Step 7: Commit**

```bash
git add reclaim/llm/gemini_connector.py reclaim/tests/test_gemini_connector.py reclaim/llm/gemini.py
git commit -m "feat: add GeminiConnector, remove reclaim/llm/gemini.py

GeminiConnector absorbs gemini.py's Vertex AI / google-generativeai
backend-selection logic as a private implementation detail (not a
module-level singleton other code reached into), and does its own
google.auth.default() pre-check so a missing GCP credential on a
machine with only GOOGLE_API_KEY actually falls back instead of
failing outright. Vertex AI SDK exceptions are translated to the
normalized LLM*Error types here — retry.py (next commit) no longer
needs to know Gemini exists."
```

---

### Task 7: Refactor `retry.py` onto the connector

**Files:**
- Modify: `reclaim/llm/retry.py`
- Modify: `reclaim/tests/test_llm_retry.py`

**Interfaces:**
- Consumes: `get_connector()`, normalized exceptions (Task 5/6).
- Produces: `call_llm()` — same public signature as before, now provider-agnostic.

- [ ] **Step 1: Update the existing latency test to mock the connector, not Gemini directly**

In `reclaim/tests/test_llm_retry.py`, find:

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

Replace with:

```python
"""Tests for LLM call latency telemetry."""

from unittest.mock import MagicMock

import pytest

import reclaim.llm.retry as retry_module
from reclaim.llm.connector import LLMError, LLMRateLimitedError
from reclaim.observability.telemetry import get_latency_stats, reset_latencies


def test_call_llm_records_latency_under_counter_prefix(monkeypatch):
    """call_llm() must record a latency sample under '{counter_prefix}.llm_call'
    so classifier/extractor timing can be measured and compared before/after
    a concurrency change, regardless of which LLM connector is configured."""
    reset_latencies()

    fake_connector = MagicMock()
    fake_connector.generate.return_value = '{"ok": true}'

    monkeypatch.setattr(retry_module, "get_connector", lambda: fake_connector)

    retry_module.call_llm("a test prompt", counter_prefix="test_stage")

    stats = get_latency_stats("test_stage.llm_call")
    assert stats["count"] == 1


def test_call_llm_retries_on_rate_limited_then_succeeds(monkeypatch):
    """A connector that raises LLMRateLimitedError once then succeeds
    should still return the successful result — proving call_llm() retries
    on the normalized exception types, not Gemini-specific ones."""
    fake_connector = MagicMock()
    fake_connector.generate.side_effect = [LLMRateLimitedError("429"), '{"ok": true}']

    monkeypatch.setattr(retry_module, "get_connector", lambda: fake_connector)

    result = retry_module.call_llm("a test prompt", counter_prefix="test_stage")

    assert result == '{"ok": true}'
    assert fake_connector.generate.call_count == 2


def test_call_llm_does_not_retry_on_plain_llm_error(monkeypatch):
    """A plain LLMError (not one of the four retryable subtypes) must not
    be retried — tenacity's retry_if_exception_type should only match the
    four normalized retryable types."""
    fake_connector = MagicMock()
    fake_connector.generate.side_effect = LLMError("not retryable")

    monkeypatch.setattr(retry_module, "get_connector", lambda: fake_connector)

    with pytest.raises(LLMError):
        retry_module.call_llm("a test prompt", counter_prefix="test_stage")

    assert fake_connector.generate.call_count == 1
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `PYTHONPATH=. uv run pytest reclaim/tests/test_llm_retry.py -v`
Expected: FAIL — `retry_module` has no attribute `get_connector` yet (it
still imports/uses `get_gemini_model_with_options`).

- [ ] **Step 3: Refactor `retry.py`**

Replace the entire contents of `reclaim/llm/retry.py` with:

```python
"""Shared LLM call with retry logic.

Provides a single retry-decorated function for calling the configured LLM
connector. Both ReturnabilityClassifier (Stage 2) and ReturnFieldExtractor
(Stage 3) use this function. Each stage wraps it in its own try/except to
implement its specific final-failure policy (reject vs fallback).

CODE-003: Retries up to LLM_MAX_RETRIES times with exponential backoff.
Provider-agnostic: retries on the normalized LLM*Error types from
reclaim.llm.connector, not any provider SDK's exception types — the
connector (e.g. GeminiConnector) is responsible for translating its own
SDK's errors into these before they ever reach this module.
"""

from __future__ import annotations

from tenacity import retry, retry_if_exception_type, stop_after_attempt, wait_exponential

from reclaim.config import LLM_MAX_RETRIES, LLM_TIMEOUT_SECONDS
from reclaim.infrastructure.settings import GEMINI_MAX_TOKENS, GEMINI_TEMPERATURE
from reclaim.llm.connector import (
    LLMConnectionError,
    LLMRateLimitedError,
    LLMTimeoutError,
    LLMUnavailableError,
    get_connector,
)
from reclaim.observability.logging import get_logger
from reclaim.observability.telemetry import counter, time_block

logger = get_logger(__name__)


@retry(
    stop=stop_after_attempt(LLM_MAX_RETRIES),
    wait=wait_exponential(multiplier=1, min=1, max=10),
    retry=retry_if_exception_type(
        (LLMTimeoutError, LLMConnectionError, LLMRateLimitedError, LLMUnavailableError)
    ),
    reraise=True,
)
def call_llm(
    prompt: str,
    counter_prefix: str = "llm",
    system_instruction: str | None = None,
    response_schema: dict | None = None,
) -> str:
    """Call the configured LLM connector with retry.

    Args:
        prompt: The prompt to send to the model.
        counter_prefix: Telemetry counter prefix (e.g., "classifier", "extractor").
        system_instruction: Optional system instruction (cached per-connector).
        response_schema: Optional JSON schema for structured output.

    Returns:
        The model's response text.

    Raises:
        LLMTimeoutError, LLMConnectionError, LLMRateLimitedError,
            LLMUnavailableError: Retryable connector errors (retried up to
            LLM_MAX_RETRIES times, then re-raised).
        LLMError: Other connector errors (not retried, caller handles).
    """
    connector = get_connector()
    try:
        with time_block(f"{counter_prefix}.llm_call"):
            return connector.generate(
                prompt,
                system_instruction=system_instruction,
                response_schema=response_schema,
                temperature=GEMINI_TEMPERATURE,
                max_output_tokens=GEMINI_MAX_TOKENS,
            )
    except LLMTimeoutError as e:
        counter(f"returns.{counter_prefix}.timeout")
        logger.warning("LLM call timed out after %ds", LLM_TIMEOUT_SECONDS)
        raise
    except LLMUnavailableError as e:
        counter(f"returns.{counter_prefix}.service_unavailable")
        logger.warning("LLM service unavailable, will retry: %s", e)
        raise
    except LLMRateLimitedError as e:
        counter(f"returns.{counter_prefix}.rate_limited")
        logger.warning("LLM rate limited, will retry: %s", e)
        raise
    except LLMConnectionError as e:
        counter(f"returns.{counter_prefix}.internal_error")
        logger.warning("LLM connection error, will retry: %s", e)
        raise
    except Exception as e:
        logger.error("LLM call failed: %s", e)
        raise
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `PYTHONPATH=. uv run pytest reclaim/tests/test_llm_retry.py -v`
Expected: PASS — all three tests green.

- [ ] **Step 5: Run the full backend suite**

Run: `PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/ -v`
Expected: PASS — every test green, including the untouched
`test_extraction_pipeline.py` and `test_llm_budget.py`.

- [ ] **Step 6: Commit**

```bash
git add reclaim/llm/retry.py reclaim/tests/test_llm_retry.py
git commit -m "refactor: retry.py talks to the connector protocol, not Gemini directly

call_llm() now calls get_connector().generate(...) and retries on the
four normalized LLM*Error types instead of importing
google.api_core.exceptions and catching Vertex AI's own exception
classes. Zero google.* imports remain in this file — a second
connector (if one's ever added) needs no changes here."
```

---

### Task 8: Baseline + diff gate for the eval harness

**Files:**
- Create: `tests/eval/compare_baseline.py`

**Interfaces:**
- Consumes: `tests/eval/run_evals.py`'s `load_cases()`, `send_single()`,
  `send_batch()`, `evaluate_case()`, `generate_report()` (all already exist,
  unchanged).
- Produces: `tests/eval/baseline.json` is NOT created by this task — it's
  generated once, deliberately, by a human running `compare_baseline.py
  --write-baseline` against a known-good config (see Final Verification).

- [ ] **Step 1: Implement `compare_baseline.py`**

Create `tests/eval/compare_baseline.py`:

```python
#!/usr/bin/env python3
"""
Diff a fresh eval run against a checked-in baseline — the mechanical gate
for "did this model/prompt swap regress quality."

Usage:
    # Compare current config against the checked-in baseline
    python tests/eval/compare_baseline.py

    # Same options as run_evals.py
    python tests/eval/compare_baseline.py --tag amazon --judges

    # After reviewing a passing comparison, accept it as the new baseline
    python tests/eval/compare_baseline.py --write-baseline

Exit code is non-zero if any case that passed on the baseline now fails.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

try:
    from tests.eval.run_evals import (
        DEFAULT_URL,
        evaluate_case,
        generate_report,
        load_cases,
        send_batch,
        send_single,
    )
except ModuleNotFoundError:
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))
    from tests.eval.run_evals import (
        DEFAULT_URL,
        evaluate_case,
        generate_report,
        load_cases,
        send_batch,
        send_single,
    )

BASELINE_PATH = Path(__file__).parent / "baseline.json"


def _cases_by_id(report: dict) -> dict[str, dict]:
    return {c["case_id"]: c for c in report["cases"]}


def compare(baseline: dict, candidate: dict) -> dict:
    """
    Diff a candidate report against the baseline.

    Returns a dict with:
        overall_pass_rate_delta: float (percentage points, candidate - baseline)
        per_tag_deltas: dict[tag, {"baseline": float, "candidate": float, "delta": float}]
        failure_breakdown_deltas: dict[eval_name, int] (candidate count - baseline count)
        regressions: list of case_ids that passed on baseline and fail on candidate
        regressed: bool — True if `regressions` is non-empty
    """
    baseline_cases = _cases_by_id(baseline)
    candidate_cases = _cases_by_id(candidate)

    def pass_rate(cases: dict[str, dict]) -> float:
        if not cases:
            return 0.0
        return sum(1 for c in cases.values() if c["passed"]) / len(cases) * 100

    overall_delta = pass_rate(candidate_cases) - pass_rate(baseline_cases)

    # Per-tag pass rates
    def per_tag_rates(cases: dict[str, dict]) -> dict[str, float]:
        by_tag: dict[str, list[bool]] = {}
        for c in cases.values():
            for tag in c.get("tags", []):
                by_tag.setdefault(tag, []).append(c["passed"])
        return {tag: (sum(v) / len(v) * 100 if v else 0.0) for tag, v in by_tag.items()}

    baseline_tag_rates = per_tag_rates(baseline_cases)
    candidate_tag_rates = per_tag_rates(candidate_cases)
    all_tags = sorted(set(baseline_tag_rates) | set(candidate_tag_rates))
    per_tag_deltas = {
        tag: {
            "baseline": baseline_tag_rates.get(tag, 0.0),
            "candidate": candidate_tag_rates.get(tag, 0.0),
            "delta": candidate_tag_rates.get(tag, 0.0) - baseline_tag_rates.get(tag, 0.0),
        }
        for tag in all_tags
    }

    # Per-eval-name failure counts
    all_eval_names = sorted(
        set(baseline.get("failure_breakdown", {})) | set(candidate.get("failure_breakdown", {}))
    )
    failure_breakdown_deltas = {
        name: candidate.get("failure_breakdown", {}).get(name, 0)
        - baseline.get("failure_breakdown", {}).get(name, 0)
        for name in all_eval_names
    }

    # Cases that regressed: passed on baseline, fail (or missing) on candidate
    regressions = []
    for case_id, base_case in baseline_cases.items():
        if not base_case["passed"]:
            continue
        cand_case = candidate_cases.get(case_id)
        if cand_case is None or not cand_case["passed"]:
            regressions.append(case_id)

    return {
        "overall_pass_rate_delta": round(overall_delta, 1),
        "per_tag_deltas": per_tag_deltas,
        "failure_breakdown_deltas": failure_breakdown_deltas,
        "regressions": sorted(regressions),
        "regressed": len(regressions) > 0,
    }


def print_comparison(comparison: dict) -> None:
    print("\n" + "=" * 60)
    print("  Baseline Comparison")
    print("=" * 60)
    print(f"\n  Overall pass-rate delta: {comparison['overall_pass_rate_delta']:+.1f} pts")

    print("\n  Per-tag pass rate (baseline -> candidate):")
    for tag, rates in comparison["per_tag_deltas"].items():
        print(f"    {tag}: {rates['baseline']:.1f}% -> {rates['candidate']:.1f}% ({rates['delta']:+.1f} pts)")

    nonzero_failure_deltas = {k: v for k, v in comparison["failure_breakdown_deltas"].items() if v != 0}
    if nonzero_failure_deltas:
        print("\n  Failure-count deltas by eval name:")
        for name, delta in nonzero_failure_deltas.items():
            print(f"    {name}: {delta:+d}")

    if comparison["regressed"]:
        print(f"\n  REGRESSED — {len(comparison['regressions'])} case(s) that passed on baseline now fail:")
        for case_id in comparison["regressions"]:
            print(f"    - {case_id}")
    else:
        print("\n  No regressions — every case that passed on baseline still passes.")

    print()


def main():
    parser = argparse.ArgumentParser(description="Compare a fresh eval run against the checked-in baseline")
    parser.add_argument("--url", default=DEFAULT_URL, help="Base URL of the API")
    parser.add_argument("--tag", help="Filter cases by tag")
    parser.add_argument("--judges", action="store_true", help="Include LLM judge evals")
    parser.add_argument("--batch", action="store_true", help="Send all emails as a single batch")
    parser.add_argument("--token", help="Google OAuth token for authenticated endpoints")
    parser.add_argument(
        "--write-baseline", action="store_true",
        help="After running, write the candidate report as the new baseline.json (only do this after reviewing a passing comparison)",
    )
    args = parser.parse_args()

    if not BASELINE_PATH.exists():
        print(
            f"ERROR: no baseline at {BASELINE_PATH}. Run once with --write-baseline "
            "against a known-good config before comparing."
        )
        sys.exit(1)

    baseline = json.loads(BASELINE_PATH.read_text())

    cases = load_cases(args.tag)
    print(f"Loaded {len(cases)} cases" + (f" (tag: {args.tag})" if args.tag else ""))

    import httpx

    headers = {"Content-Type": "application/json", "Origin": args.url}
    if args.token:
        headers["Authorization"] = f"Bearer {args.token}"
    client = httpx.Client(headers=headers)

    start = time.monotonic()
    if args.batch:
        results_by_id = send_batch(client, args.url, cases)
        case_results = [
            evaluate_case(results_by_id.get(c["id"], {"success": False, "rejection_reason": "missing_from_batch", "stage_reached": "none"}), c, include_judges=args.judges)
            for c in cases
        ]
    else:
        case_results = [evaluate_case(send_single(client, args.url, c), c, include_judges=args.judges) for c in cases]
    elapsed = time.monotonic() - start
    client.close()

    candidate = generate_report(case_results, args.url, elapsed)
    comparison = compare(baseline, candidate)
    print_comparison(comparison)

    if args.write_baseline:
        BASELINE_PATH.write_text(json.dumps(candidate, indent=2))
        print(f"Wrote new baseline to {BASELINE_PATH}")

    sys.exit(1 if comparison["regressed"] else 0)


if __name__ == "__main__":
    main()
```

- [ ] **Step 2: Verify the script parses and the no-baseline guard works**

Run: `python tests/eval/compare_baseline.py --help 2>&1 | head -5`
Expected: argparse's usage text prints cleanly — confirms the script has no
syntax errors and its arguments are defined correctly.

Run: `python tests/eval/compare_baseline.py`
Expected: `ERROR: no baseline at .../tests/eval/baseline.json. Run once with
--write-baseline...` and exit code 1 — confirms the missing-baseline guard
works correctly before this plan creates a real baseline (Final Verification
is where one actually gets written).

- [ ] **Step 3: Commit**

```bash
git add tests/eval/compare_baseline.py
git commit -m "feat: add tests/eval/compare_baseline.py — mechanical pass/fail gate for model swaps

Diffs a fresh eval run against a checked-in baseline.json: overall
pass-rate delta, per-tag deltas (so a regression isolated to one
merchant doesn't hide in a healthy average), per-eval-name failure
count deltas, and an explicit list of cases that passed on baseline
and now fail. Exits non-zero on any regression. No baseline.json is
created by this commit — generating one requires a live run against a
known-good config, which is a Final Verification step, not something
to fake in code."
```

---

## Final Verification

- [ ] Run the full backend test suite one more time:
  `PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/ -v` —
  expect every test green, including all new ones from Tasks 1–7.
- [ ] Run `make lint` (or `ruff check reclaim/`) to confirm the new/modified
  files follow the project's formatting conventions.
- [ ] With a real `GOOGLE_API_KEY` in `.env` and `RECLAIM_USE_LLM=true`, start
  the backend (`uv run uvicorn reclaim.api.app:app --reload`) and send one
  real email through `POST /api/extract` (same smoke test used earlier in
  this project to verify Gemini connectivity) — confirm the response still
  contains a correctly classified/extracted card, proving the prompt-file
  migration and connector refactor didn't change real behavior.
- [ ] Generate the first real baseline:
  `python tests/eval/gen_synthetic.py` (if `tests/eval/fixtures/synthetic-emails.json`
  needs regenerating) then
  `python tests/eval/compare_baseline.py --write-baseline --judges`
  against the local server from the previous step. Review the printed
  report by hand before trusting it — this is the one judgment call in the
  whole plan that a mechanical check can't make for you.
  Commit the resulting `tests/eval/baseline.json`.
- [ ] Confirm the swap workflow end-to-end: temporarily set `GEMINI_MODEL` in
  `.env` to a deliberately wrong value (e.g. `gemini-nonexistent-model`), run
  `python tests/eval/compare_baseline.py`, and confirm it reports every case
  regressed (100% failure) with a non-zero exit code — this is the exact
  failure mode (a dead/wrong model silently shipping) that started this
  whole piece of work, and it must show up as a loud, mechanical failure
  now. Revert `GEMINI_MODEL` back afterward.
