"""Order emails as messy as real ones, through the whole server.

The AI's answers were saved by tests/eval/record_realistic.py. The emails, and
what a shopper would expect from them, are in tests/eval/realistic_emails.py.
"""

from __future__ import annotations

import base64
import json
import logging
import re
from datetime import datetime

import pytest

from reclaim.returns.extractor import ReturnableReceiptExtractor
from reclaim.returns.models import ReturnCard
from tests.eval.realistic_emails import ORDERS, PRIVATE, Email, Order, all_emails
from tests.eval.realistic_replay import CARDS, cards_by_order, replay, run, saved_answers


@pytest.fixture(scope="module")
def replayed() -> dict:
    """Every order's emails in one batch each, and everything the AI was asked."""
    asked: list[str] = []
    answer = replay(saved_answers())

    def ask(prompt, *args, **kwargs):
        asked.append(prompt)
        return answer(prompt, *args, **kwargs)

    responses = run(ask, [order.emails for order in ORDERS])
    cards = {
        order.name: [result["card"] for result in response["results"] if result["success"]]
        for order, response in zip(ORDERS, responses, strict=True)
    }
    return {"cards": cards, "asked": asked}


def _orders(*, shown: bool) -> list:
    return [
        pytest.param(
            order,
            id=order.name,
            marks=pytest.mark.xfail(reason=order.known_gap, strict=True) if order.known_gap else (),
        )
        for order in ORDERS
        if bool(order.return_by) == shown
    ]


@pytest.mark.parametrize("order", _orders(shown=True))
def test_the_emails_of_one_order_give_one_card_with_the_right_deadline(replayed, order: Order):
    cards = replayed["cards"][order.name]

    assert len(cards) == 1
    card = cards[0]
    assert card["return_by_date"][:10] == order.return_by
    assert card["order_number"] == order.number
    assert sorted(card["source_email_ids"]) == sorted(email.id for email in order.emails)
    if order.item:
        assert order.item in card["item_summary"]
    assert card["delivered"] == bool(order.delivered)
    if order.delivered:
        assert card["delivery_date"][:10] == order.delivered


@pytest.mark.parametrize("order", _orders(shown=False))
def test_emails_with_nothing_to_send_back_give_no_card(replayed, order: Order):
    assert replayed["cards"][order.name] == []


def _spelled_out(text: str) -> str:
    """The text, and what is hidden in it as base64."""
    hidden = []
    for word in re.findall(r"[\w+/-]{12,}", text):
        for start in range(4):
            part = word[start : start + (len(word) - start) // 4 * 4]
            hidden.append(base64.urlsafe_b64decode(part.replace("+", "-").replace("/", "_")))
    return text + b" ".join(hidden).decode("latin-1")


def test_the_order_of_the_emails_does_not_matter(replayed):
    orders = [order for order in ORDERS if len(order.emails) > 1]
    responses = run(replay(saved_answers()), [order.emails[::-1] for order in orders])
    for order, response in zip(orders, responses, strict=True):
        [card] = [result["card"] for result in response["results"]]
        [expected] = replayed["cards"][order.name]
        for field in ("return_by_date", "delivery_date", "delivered", "return_window_days"):
            assert card[field] == expected[field], (order.name, field)


def _card(**details) -> ReturnCard:
    return ReturnCard(
        id="1", user_id="u", merchant="Shop", **{"item_summary": "Purchase", **details}
    )


def _day(text: str) -> datetime:
    return datetime.fromisoformat(text)


ARRIVED = {"delivery_date": _day("2026-12-10"), "delivered": True}
JAN_9 = {"return_by_date": _day("2027-01-09"), "confidence": "estimated"}


@pytest.mark.parametrize(
    ("one", "other", "return_by"),
    [
        ({**ARRIVED, "return_window_days": 30}, {"return_window_days": 14}, "2026-12-24"),
        (ARRIVED, {"delivery_date": _day("2026-12-18"), "return_window_days": 14}, "2026-12-24"),
        (ARRIVED, {**ARRIVED, "delivery_date": _day("2026-12-12")}, "2027-01-09"),
        (
            {"delivery_date": _day("2026-12-15")},
            {"delivery_date": _day("2026-12-10")},
            "2027-01-09",
        ),
        (
            {"return_by_date": _day("2027-01-31"), "confidence": "exact"},
            {"return_by_date": _day("2026-12-20"), "confidence": "exact"},
            "2026-12-20",
        ),
        ({"return_by_date": _day("2027-01-31"), "confidence": "exact"}, ARRIVED, "2027-01-31"),
        (JAN_9, {**JAN_9, "return_by_date": _day("2027-01-04")}, "2027-01-04"),
        # Macy's counts from the day of the order, whatever else is known
        (
            {"merchant_domain": "macys.com", "order_date": _day("2026-12-01")},
            {"merchant_domain": "macys.com", **ARRIVED, "return_window_days": 30},
            "2026-12-31",
        ),
        (
            {"merchant_domain": "macys.com", "return_by_date": _day("2026-12-31")},
            {"merchant_domain": "macys.com", **ARRIVED, **JAN_9, "return_window_days": 30},
            "2026-12-31",
        ),
    ],
)
def test_two_emails_that_disagree_give_the_earlier_deadline(one, other, return_by):
    extractor = ReturnableReceiptExtractor()
    for first, second in ((one, other), (other, one)):
        card = _card(**first)
        extractor._fill_from_siblings(card, [_card(**second)])
        assert card.return_by_date == _day(return_by)


def test_a_product_name_from_any_email_is_used():
    card = _card()
    ReturnableReceiptExtractor()._fill_from_siblings(card, [_card(item_summary="Blue Mug")])
    assert card.item_summary == "Blue Mug"


def test_an_order_is_not_lost_if_the_html_is_only_pictures():
    text = (
        "View this email in your browser\n\nOrder A1234 confirmed. Thank you!\n"
        "Hand Coffee Grinder, Walnut $92.00\nReturns within 14 days of delivery."
        "\nWe will write again when it ships. Questions? Just reply to this email."
    )
    seen = []

    def ask(prompt, counter_prefix="llm", **_):
        seen.append(prompt)
        if counter_prefix == "classifier":
            return (
                '{"reason": "", "is_returnable": true, "confidence": 1, '
                '"receipt_type": "product_order"}'
            )
        return '{"merchant_name": "Shop", "item_summary": "Hand Coffee Grinder"}'

    html = '<img src="https://a.example/x.png"><p>Unsubscribe</p>'
    run(ask, [[Email("m1", "2026-12-01T10:00:00", "Shop <a@shop.example>", "Order", text, html)]])
    assert len(seen) == 2
    assert all("Walnut" in prompt and "14 days" in prompt for prompt in seen)


def test_the_test_emails_do_contain_the_private_details():
    """Or the test below would prove nothing."""
    emails = _spelled_out(json.dumps([e.as_request() for e in all_emails()], ensure_ascii=False))
    assert [detail for detail in PRIVATE if detail not in emails] == []


def test_the_ai_is_not_told_who_the_customer_is(replayed):
    leaked = {
        detail: re.sub(r"\s+", " ", _spelled_out(prompt)).split(detail)[0][-60:]
        for prompt in replayed["asked"]
        for detail in PRIVATE
        if detail in _spelled_out(prompt)
    }
    assert leaked == {}
    assert not any("://" in prompt for prompt in replayed["asked"])


def test_the_logs_do_not_say_who_the_customer_is_or_what_they_bought(caplog):
    with caplog.at_level(logging.INFO):
        run(replay(saved_answers()), [order.emails for order in ORDERS])
    bought = [text for order in ORDERS for text in (order.item, order.number) if text]
    assert caplog.text
    assert [detail for detail in [*PRIVATE, *bought] if detail in caplog.text] == []


def test_the_extension_is_tested_with_what_the_server_sends_now():
    assert cards_by_order(replay(saved_answers())) == json.loads(CARDS.read_text()), (
        "Run: PYTHONPATH=. python tests/eval/record_realistic.py"
    )
