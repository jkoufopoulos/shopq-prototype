"""
Route-level tests for the /extract endpoint.

Focused on the fail-loud contract: a Gemini/LLM outage must be *visible* in the
response stats, not silently swallowed into a "not returnable" rejection that
is indistinguishable from an empty inbox. (This is the exact failure mode that
let the 2026-12-20 Gemini outage go undetected — every classification errored
server-side, the HTTP call still returned 200 with 0 cards, and the extension
showed a cheerful "no purchases found".)
"""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from reclaim.api.app import app
from reclaim.api.middleware.user_auth import AuthenticatedUser, get_current_user
from reclaim.api.routes.extract import ExtractEmail
from reclaim.infrastructure import llm_budget
from reclaim.infrastructure.llm_budget import check_budget
from reclaim.returns.field_extractor import ReturnFieldExtractor
from reclaim.returns.returnability_classifier import ReturnabilityClassifier

# mail.google.com is always an allowed origin, so the CSRF middleware lets the
# request through without needing a configured extension ID.
_GMAIL_ORIGIN = {"Origin": "https://mail.google.com"}


@pytest.fixture
def client():
    """TestClient with auth overridden to a fixed test user."""
    app.dependency_overrides[get_current_user] = lambda: AuthenticatedUser(
        id="test-user-id", email="tester@example.com"
    )
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()


def _amazon_email(email_id: str = "msg-1") -> dict:
    return {
        "email_id": email_id,
        "from_address": "auto-confirm@amazon.com",
        "subject": "Ordered: your order",
        "body": "Order # 112-1234567-1234567\n* Widget\n  Quantity: 1\n  9.99 USD",
    }


def test_extract_surfaces_classifier_llm_errors_in_stats(client, monkeypatch):
    """When the classifier's LLM call errors, the email is dropped BUT the
    response must report classifier_errors > 0 so the client can tell an
    outage apart from a genuinely empty result."""
    monkeypatch.setenv("RECLAIM_USE_LLM", "true")

    def _boom(*_args, **_kwargs):
        raise RuntimeError("Vertex 404: Publisher model not found")

    monkeypatch.setattr(ReturnabilityClassifier, "_call_llm_with_retry", _boom)

    resp = client.post("/api/extract", headers=_GMAIL_ORIGIN, json={"emails": [_amazon_email()]})

    assert resp.status_code == 200
    stats = resp.json()["stats"]
    assert stats["classifier_errors"] == 1, "LLM outage must be visible in stats"
    assert stats["cards_extracted"] == 0
    # It still counts as a classifier-stage rejection (error is a subset of it).
    assert stats["rejected_classifier"] == 1


def test_extract_no_classifier_errors_on_healthy_empty_result(client, monkeypatch):
    """A genuine 'not returnable' decision (no LLM error) must NOT inflate
    classifier_errors — the signal has to mean 'system failure', nothing else."""
    monkeypatch.setenv("RECLAIM_USE_LLM", "false")  # conservative-default path, no LLM call

    resp = client.post("/api/extract", headers=_GMAIL_ORIGIN, json={"emails": [_amazon_email()]})

    assert resp.status_code == 200
    assert resp.json()["stats"]["classifier_errors"] == 0


# ---------------------------------------------------------------------------
# Emails that could not be checked must be identifiable, so the extension can
# send exactly those again instead of marking the whole batch as done.
# ---------------------------------------------------------------------------


def _blocked_email(email_id: str) -> dict:
    """An email the free Stage 1 filter always rejects (no AI call)."""
    return {
        "email_id": email_id,
        "from_address": "receipts@uber.com",
        "subject": "Your Tuesday trip with Uber",
        "body": "Thanks for riding. Total $12.00",
    }


def _by_id(resp) -> dict[str, dict]:
    return {r["email_id"]: r for r in resp.json()["results"]}


def _post(client, *emails: dict):
    resp = client.post("/api/extract", headers=_GMAIL_ORIGIN, json={"emails": list(emails)})
    assert resp.status_code == 200
    return resp


def test_every_result_names_its_email_even_when_rejected(client, monkeypatch):
    monkeypatch.setenv("RECLAIM_USE_LLM", "false")

    resp = _post(client, _blocked_email("msg-blocked"), _amazon_email("msg-order"))

    assert set(_by_id(resp)) == {"msg-blocked", "msg-order"}


def test_final_answers_are_not_marked_for_retry(client, monkeypatch):
    monkeypatch.setenv("RECLAIM_USE_LLM", "false")

    resp = _post(client, _blocked_email("msg-blocked"), _amazon_email("msg-order"))

    assert [r["retry_reason"] for r in resp.json()["results"]] == [None, None]
    assert resp.json()["stats"]["over_daily_limit"] == 0
    assert resp.json()["stats"]["daily_limit_resets_in_s"] is None


def test_email_over_the_daily_limit_is_marked_for_retry(client, monkeypatch):
    """Reaching the AI cap means "not checked yet", never "not a purchase"."""
    monkeypatch.setenv("RECLAIM_USE_LLM", "false")
    monkeypatch.setattr(
        "reclaim.returns.extractor.check_budget",
        lambda user_id: check_budget(user_id, user_limit=0),
    )

    resp = _post(client, _blocked_email("msg-blocked"), _amazon_email("msg-order"))

    results = _by_id(resp)
    assert results["msg-order"]["retry_reason"] == "daily_limit"
    assert results["msg-blocked"]["retry_reason"] is None, "Stage 1 needs no AI call"
    stats = resp.json()["stats"]
    assert stats["over_daily_limit"] == 1
    assert stats["rejected_filter"] == 1, "a capped email is not a filter rejection"
    assert 0 < stats["daily_limit_resets_in_s"] <= 24 * 60 * 60


def test_a_batch_that_runs_past_midnight_does_not_report_another_day(client, monkeypatch):
    """The extension pauses for as long as this says, and the limit has just been reset."""
    monkeypatch.setenv("RECLAIM_USE_LLM", "false")
    clock = {"now": datetime(2027, 1, 1, 23, 59, 50, tzinfo=UTC)}
    monkeypatch.setattr(llm_budget, "_utc_now", lambda: clock["now"])

    def _over_limit_then_midnight(user_id):
        status = check_budget(user_id, user_limit=0)
        clock["now"] += timedelta(seconds=15)
        return status

    monkeypatch.setattr("reclaim.returns.extractor.check_budget", _over_limit_then_midnight)

    resp = _post(client, _amazon_email("msg-order"))

    assert resp.json()["stats"]["daily_limit_resets_in_s"] == 10


def test_email_whose_ai_call_failed_is_marked_for_retry(client, monkeypatch):
    monkeypatch.setenv("RECLAIM_USE_LLM", "true")

    def _boom(*_args, **_kwargs):
        raise RuntimeError("Vertex 503")

    monkeypatch.setattr(ReturnabilityClassifier, "_call_llm_with_retry", _boom)

    resp = _post(client, _blocked_email("msg-blocked"), _amazon_email("msg-order"))

    results = _by_id(resp)
    assert results["msg-order"]["retry_reason"] == "error"
    assert results["msg-blocked"]["retry_reason"] is None


@pytest.mark.parametrize(
    "answer",
    [RuntimeError("Vertex 503"), '{"merchant_name": "Etsy", "item_summary": "Mug, bl'],
    ids=["call failed", "answer cut off"],
)
def test_purchase_whose_details_the_ai_did_not_give_is_marked_for_retry(
    client, monkeypatch, answer
):
    """Saving it anyway would leave an order without a deadline, so without a reminder."""
    monkeypatch.setenv("RECLAIM_USE_LLM", "true")
    verdict = '{"is_returnable": true, "confidence": 0.9, "receipt_type": "product_order"}'
    monkeypatch.setattr(ReturnabilityClassifier, "_call_llm_with_retry", lambda *_, **__: verdict)

    def _details(*_args, **_kwargs):
        if isinstance(answer, Exception):
            raise answer
        return answer

    monkeypatch.setattr(ReturnFieldExtractor, "_call_llm_with_retry", _details)
    calls_before = check_budget("test-user-id").user_calls_today

    result = _by_id(_post(client, _amazon_email("msg-1")))["msg-1"]

    assert result["retry_reason"] == "error"
    assert result["success"] is False
    assert result["card"] is None
    calls = check_budget("test-user-id").user_calls_today - calls_before
    assert calls == 2, "a failed call costs money, so it counts towards the limit"


def test_email_that_crashes_the_pipeline_is_marked_for_retry(client, monkeypatch):
    monkeypatch.setenv("RECLAIM_USE_LLM", "false")

    def _crash(*_args, **_kwargs):
        raise ValueError("unexpected")

    monkeypatch.setattr(ReturnFieldExtractor, "extract", _crash)

    resp = _post(client, _amazon_email("msg-order"))

    assert _by_id(resp)["msg-order"]["retry_reason"] == "error"


def test_extension_trims_emails_to_the_limits_enforced_here():
    """One field over its limit gets the whole batch rejected, so the extension
    trims first. That only works while both sides use the same numbers."""
    api_js = Path(__file__).parents[2] / "extension/modules/returns/api.js"
    block = re.search(r"MAX_FIELD_CHARS = \{(.*?)\}", api_js.read_text(), re.DOTALL).group(1)
    extension_limits = {name: int(limit) for name, limit in re.findall(r"(\w+): (\d+)", block)}

    server_limits = {
        name: rule["maxLength"]
        for name, schema in ExtractEmail.model_json_schema()["properties"].items()
        for rule in [schema, *schema.get("anyOf", [])]
        if "maxLength" in rule
    }

    assert extension_limits == server_limits
