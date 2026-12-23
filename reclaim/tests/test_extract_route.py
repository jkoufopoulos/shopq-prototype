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

import pytest
from fastapi.testclient import TestClient

from reclaim.api.app import app
from reclaim.api.middleware.user_auth import AuthenticatedUser, get_current_user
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
