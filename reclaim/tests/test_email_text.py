"""What is taken out of an email before the AI sees it, and what has to stay."""

from __future__ import annotations

import time

import pytest

from reclaim.utils.email_text import hide_customer, may_point_to_html, readable_text
from reclaim.utils.redaction import redact_pii


@pytest.mark.parametrize(
    ("raw", "readable"),
    [
        ("Wool\u00adRunner \u200b\u034f  $98", "WoolRunner $98"),
        ("Track (\nhttps://a.example/x?u=1\n)\nMug", "Track\nMug"),
        ("[View order](https://a.example/x) today", "View order today"),
        ("td, th.wide {\ncolor: red;\n}\n@media (x) {\np { margin: 0 }\n}\nMug x 1", "Mug x 1"),
        ("Hi {name}, 20% off {code}", "Hi {name}, 20% off {code}"),
        ("Sweater {Size: M, Color: Red} $98", "Sweater {Size: M, Color: Red} $98"),
        ("Mug (www.shop.example/u?e=dana%40example.com) $12", "Mug $12"),
        ("Mug\n----------\n$12", "Mug\n---\n$12"),
        (None, ""),
    ],
)
def test_only_the_words_are_left(raw, readable):
    assert readable_text(raw) == readable


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Your email client might not support HTML formatted email.", True),
        ("Open the link to view this email in a browser", True),
        ("Order #123\nWool Runner, $98\nArrives Friday", False),
        ("View this email in your browser\n" + "Wool Runner, size 9, $98.00\n" * 40, False),
    ],
)
def test_a_text_part_that_points_to_the_html_is_recognized(text, expected):
    assert may_point_to_html(text) is expected


@pytest.mark.parametrize(
    "text",
    [
        "Shipping Address\nDana Whitfield\n48 Marlowe Street\nApt 5C\nPortland, ME 04101",
        "DELIVERY ADDRESS\nDana Whitfield48 Marlowe StreetApt 5CPortland, ME 04101",
        "Shipped\nto\n\nDana Whitfield\n\n48 Marlowe\n\nPortland,\nME,\n04101",
        "Ship to: Priya Raman, Flat 3, 12 Harrow Road, London W2 1XX",
        "Customer: Dana\n Whitfield",
        "Bill to DANA WHITFIELD",
        "Thanks for your order, Dana",
        "Dana, your package arrived",
        "Dana - PORTLAND, ME",
        "Contact dana.whitfield@example.com",
        "Contact dana.whitfield%40example.com",
        "Shipping address\nPriya Raman\n12 Harrow Creek Drive\nApt #4\nPortland, ME 04101",
        "Ship to\nPriya Raman\n5 Harrow Street\nDublin D02 X285",
        "Dana M. Whitfield",
        "Dana's order has shipped",
        "Thanks Dana. See you soon",
    ],
)
def test_the_customer_is_hidden(text):
    hidden = hide_customer(text, "Dana Whitfield").lower()
    for detail in ("dana", "whitfield", "marlowe", "priya", "harrow", "04101", "w2 1xx"):
        assert detail not in hidden


@pytest.mark.parametrize(
    "text",
    [
        "Rose Gold Ring, Rose quartz stone - M",
        "Shipped to you: 2 Wool Runner, size 9, $98.00, order 48213",
        "Delivery to your door\nQty 1\n12 Taper Candles\n$24.00\nOrder 10023",
        "Customer favorite: 6 Harbor mugs in one box",
        "Order Number: 5641870023",
    ],
)
def test_the_order_is_not_hidden(text):
    assert hide_customer(text, "Rose Harbor") == text


@pytest.mark.parametrize(
    ("account", "in_email"),
    [("Dana Marie Whitfield", "Dana Whitfield"), ("Dana Whitfield Jr.", "Dana Whitfield Jr.")],
)
def test_a_name_that_is_written_differently_is_hidden(account, in_email):
    assert hide_customer(f"For {in_email} today", account).startswith("For [NAME]")


@pytest.mark.parametrize(
    ("before", "kept"),
    [
        (
            "Delivery details\nArrives Tuesday, Dec 15\nFree returns within 14 days of delivery\n",
            ["Dec 15", "within 14 days"],
        ),
        (
            "Shipped to: Dana Whitfield\nWool Coat\nArrives Dec 15. Returns within 14 days\n",
            ["Wool Coat", "Dec 15", "within 14 days"],
        ),
        ("Ship to\nDec 15\n", ["Dec 15"]),
        ("Customer: Dana\nCanvas Storage Box 3 pack\n48213\nShip to\n", ["Storage Box 3 pack"]),
    ],
)
def test_what_is_between_the_title_and_the_address_stays(before, kept):
    hidden = hide_customer(
        f"{before}48 Marlowe Street\nPortland, ME 04101\nBlue Mug", "Dana Whitfield"
    )
    assert "Marlowe" not in hidden and "04101" not in hidden
    assert all(words in hidden for words in [*kept, "Blue Mug"]), hidden


def test_without_a_name_the_address_is_still_hidden():
    text = "Ship to: Dana Whitfield, 48 Marlowe Street, Portland, ME 04101\nBlue Mug"
    assert hide_customer(text, None) == "Ship to: [ADDRESS]\nBlue Mug"


@pytest.mark.parametrize("street", ["1190 19th St NW", "35 W 4th St", "77 Old Mill Avenue"])
def test_more_kinds_of_streets_are_masked(street):
    assert redact_pii(f"Sent to {street}, today") == "Sent to [ADDRESS], today"


@pytest.mark.parametrize(
    "item", ["500 GB External Hard Drive", "2 Wool Runner", "12 Taper Candles"]
)
def test_products_with_a_number_are_not_streets(item):
    assert redact_pii(item) == item


@pytest.mark.parametrize(
    "piece",
    [
        *["a", "{", "a,\n", "[a", "a{b:c", "/*", "1 Aa Bb ", "a@", "( ", "customer "],
        *["https://x ", "(https://a", "(www.a", "shipping to 1 a ", "ship to 1 A st "],
    ],
)
def test_an_email_made_to_be_slow_is_not(piece):
    text = piece * (500_000 // len(piece))  # the most that the server accepts
    started = time.monotonic()
    hide_customer(readable_text(text), "Dana Whitfield")
    assert time.monotonic() - started < 5
