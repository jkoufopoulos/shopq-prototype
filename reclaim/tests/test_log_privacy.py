"""What the server must never write to its logs.

Logs are kept for weeks and can be read by anyone with access to the cloud
project, so a Gmail access token or the text of someone's email must not end up
there. docs/privacy.html promises this to users.
"""

from __future__ import annotations

import json
import logging

import httpx
import pytest
from fastapi.testclient import TestClient

from reclaim.api.app import app
from reclaim.api.middleware import user_auth
from reclaim.returns.field_extractor import ReturnFieldExtractor
from reclaim.returns.returnability_classifier import ReturnabilityClassifier

TOKEN = "ya29.secret-access-token"
ACCOUNT = {"id": "108-account-id", "email": "shopper@example.com", "name": "Sam Shopper"}

VERDICT = {
    "is_returnable": True,
    "confidence": 0.9,
    "receipt_type": "product_order",
    "reason": "REASON-TEXT",
}
FIELDS = {
    "merchant_name": "MERCHANT-NAME",
    "item_summary": "ITEM-NAME lamp",
    "order_number": "112-1234567-1234567",
    "order_date": "2027-01-02",
    "delivery_date": "2027-01-04",
    "explicit_return_by": "2027-02-03",
    "return_policy_quote": "QUOTE-TEXT",
}

PRIVATE = [
    TOKEN,
    *ACCOUNT.values(),
    "amazon.com",
    "SENDER-NAME",
    "SUBJECT-TEXT",
    "BODY-TEXT",
    "112-1234567-1234567",
    "112-7654321-7654321",
    "2027-02-03",
    "REASON-TEXT",
    "MERCHANT-NAME",
    "ITEM-NAME",
    "QUOTE-TEXT",
]


def _email(email_id: str = "msg-1", **changes) -> dict:
    return {
        "email_id": email_id,
        "from_address": "SENDER-NAME <orders@amazon.com>",
        "subject": "SUBJECT-TEXT your order",
        "body": "BODY-TEXT Order # 112-1234567-1234567",
        "received_at": "2027-01-02T10:00:00+00:00",
        **changes,
    }


@pytest.fixture
def ai(monkeypatch):
    """Choose what the AI model replies. An exception is raised instead.

    `post` always uses this, so no test can reach the real AI.
    """

    def _ai(verdict=VERDICT, fields=FIELDS):
        def replying(reply):
            def call(*_args, **_kwargs):
                if isinstance(reply, Exception):
                    raise reply
                return reply if isinstance(reply, str) else json.dumps(reply)

            return call

        monkeypatch.setattr(ReturnabilityClassifier, "_call_llm_with_retry", replying(verdict))
        monkeypatch.setattr(ReturnFieldExtractor, "_call_llm_with_retry", replying(fields))

    _ai()
    return _ai


@pytest.fixture
def post(monkeypatch, caplog, ai):  # noqa: ARG001
    """Send emails to the real app, sign-in included. Google's answers are faked."""

    def google(request: httpx.Request) -> httpx.Response:
        if "tokeninfo" in str(request.url):
            return httpx.Response(200, json={"aud": "our-client-id"})
        return httpx.Response(200, json=ACCOUNT)

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        user_auth.httpx,
        "AsyncClient",
        lambda: real_client(transport=httpx.MockTransport(google)),
    )
    monkeypatch.setenv("GOOGLE_OAUTH_CLIENT_ID", "our-client-id")
    monkeypatch.setenv("RECLAIM_USE_LLM", "true")
    user_auth._token_cache.clear()

    def _post(*emails: dict) -> httpx.Response:
        with caplog.at_level(logging.INFO):
            return TestClient(app).post(
                "/api/extract",
                headers={"Origin": "https://mail.google.com", "Authorization": f"Bearer {TOKEN}"},
                json={"emails": list(emails)},
            )

    yield _post
    user_auth._token_cache.clear()


def _leaks(caplog) -> list[str]:
    return [text for text in PRIVATE if text in caplog.text]


@pytest.mark.parametrize(
    "replies",
    [
        {},
        {"verdict": {**VERDICT, "is_returnable": False}},
        {"verdict": "BODY-TEXT is not JSON"},
        {"verdict": {**VERDICT, "receipt_type": "BODY-TEXT"}},
        {"fields": "ITEM-NAME is not JSON"},
        {"fields": {**FIELDS, "item_summary": ["ITEM-NAME"]}},
        {"fields": {**FIELDS, "explicit_return_by": "2030-02-03"}},
    ],
    ids=[
        "purchase",
        "not a purchase",
        "garbled verdict",
        "unknown verdict",
        "garbled fields",
        "wrong field type",
        "implausible date",
    ],
)
def test_checking_an_email_logs_nothing_from_it(post, ai, caplog, replies):
    ai(**replies)

    resp = post(_email())

    assert resp.status_code == 200
    assert "Extraction complete: 1 emails" in caplog.text, "the log still says what happened"
    assert _leaks(caplog) == []


@pytest.mark.parametrize(
    ("subject", "rule", "matched_words"),
    [
        ("Your DoorDash order", "grocery_food", "doordash"),
        ("How did we do?", "survey_feedback", "how did we do"),
    ],
)
def test_skipping_an_email_logs_the_rule_but_not_the_words_it_matched(
    post, caplog, subject, rule, matched_words
):
    resp = post(_email(subject=subject))

    assert resp.json()["results"][0]["stage_reached"] == "filter"
    assert f"'reason': '{rule}'" in caplog.text
    assert matched_words not in caplog.text.lower()
    assert _leaks(caplog) == []


def test_merging_and_cancelling_orders_logs_nothing_from_them(post, caplog):
    resp = post(
        _email("msg-1"),
        _email("msg-2", subject="SUBJECT-TEXT shipped"),
        _email("msg-3", subject="Your order has been cancelled"),
        _email("msg-4", subject="Order cancelled", body="BODY-TEXT 112-7654321-7654321"),
    )

    assert resp.status_code == 200
    assert "Cancellation detected" in caplog.text
    assert _leaks(caplog) == []


def test_a_crash_logs_where_it_happened_but_not_the_email(post, caplog, monkeypatch):
    def crash(*_args, **_kwargs):
        raise ValueError("Invalid isoformat string: 'BODY-TEXT'")

    monkeypatch.setattr(ReturnFieldExtractor, "extract", crash)

    resp = post(_email())

    assert resp.json()["results"][0]["retry_reason"] == "error"
    assert "ValueError at test_log_privacy.py:" in caplog.text
    assert _leaks(caplog) == []


def test_an_ai_outage_still_logs_the_reason(post, ai, caplog):
    """The message is what identified the 2026-12-20 outage, and has no email text."""
    ai(verdict=RuntimeError("404 Publisher model not found"))

    post(_email())

    assert "404 Publisher model not found" in caplog.text


def test_rejecting_an_oversized_email_logs_only_which_field_was_wrong(post, caplog):
    resp = post(_email(body="BODY-TEXT" + "x" * 50_000))

    assert resp.status_code == 422
    assert "body" in caplog.text
    assert "string_too_long" in caplog.text
    assert _leaks(caplog) == []
