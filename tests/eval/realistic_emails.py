"""Emails that are as messy as real ones, about people and orders that don't exist.

The cases in synthetic-emails.json are short and tidy. Real order emails have
thousands of characters of tracking links, invisible filler and CSS around the
few lines that matter, and name the customer in several places. Each shape below
copies one seen in a real inbox. Everything in it is invented.

`ORDERS` lists what a shopper would expect to see for each order. Used by
reclaim/tests/test_realistic_emails.py and tests/eval/record_realistic.py.
"""

from __future__ import annotations

import base64
import hashlib
import re
from dataclasses import dataclass

# The customer. test_realistic_emails.py checks that none of this reaches the AI.
NAME = "Dana Whitfield"
EMAIL = "dana.whitfield@example.com"
PHONE = "207-555-0143"
HOME = ["48 Marlowe Street", "Apt 5C", "Portland, ME 04101"]
BILLING = ["1190 19th St NW", "Unit B", "Washington DC 20036"]
GIFT_NAME = "Priya Raman"
GIFT = ["Flat 3, 12 Harrow Road", "London", "W2 1XX"]

PRIVATE = [
    "Dana",
    "Whitfield",
    "dana.whitfield",
    "555-0143",
    "Marlowe",
    "04101",
    "19th St",
    "20036",
    "Priya",
    "Raman",
    "Harrow",
    "W2 1XX",
]


@dataclass
class Email:
    id: str
    sent: str  # ISO date and time
    sender: str
    subject: str
    text: str = ""
    html: str = ""

    def as_request(self) -> dict:
        """The email as the extension sends it to the server."""
        return {
            "email_id": self.id,
            "from_address": self.sender,
            "subject": self.subject,
            "body": self.text or _flatten(self.html),
            "body_html": self.html or None,
            "received_at": f"{self.sent}+00:00",
        }


@dataclass
class Order:
    """What the emails of one order should lead to. No `return_by` = not shown."""

    name: str
    emails: list[Email]
    return_by: str | None = None
    number: str | None = None
    item: str | None = None  # a word that has to be in the item's name
    delivered: str | None = None
    known_gap: str | None = None  # why it's wrong today


# ---------------------------------------------------------------------------
# The mess
# ---------------------------------------------------------------------------


def _token(seed: str, length: int) -> str:
    """Letters and digits like those in a tracking link, the same on every run."""
    out = ""
    while len(out) < length:
        digest = hashlib.sha256(f"{seed}{len(out)}".encode()).digest()
        out += base64.urlsafe_b64encode(digest).decode().rstrip("=")
    return out[:length]


def link(shop: str, what: str, length: int = 400, reveals_email: bool = False) -> str:
    who = base64.urlsafe_b64encode(f"contact={EMAIL}".encode()).decode() if reveals_email else ""
    return f"https://click.{shop}/u/{who}/{_token(shop + what, length)}"


FILLER = "\n".join(["͏     ­ ͏     ­ ͏     ­ ͏     ­ ͏", "     ­ ͏     ­ ͏     ­ ͏     ­"] * 40)

CSS = (
    """96

/* What it does: Remove spaces around the email design
added by some email clients. */
html, body {
Margin: 0 auto !important;
padding: 0 !important;
}
/* What it does: Stops email clients resizing small text. */
* {
-ms-text-size-adjust: 100%;
}
"""
    + "\n".join(
        f"""th.column_{n},
.column_{n} > table th,
div[style*="Margin: {n}px 0"] {{
padding-right: {n}px !important;
font-family:
'Arial',-apple-system,'Segoe
UI',sans-serif !important;
}}"""
        for n in range(1, 31)
    )
    + """
@media only screen and (max-width:480px) {
h1, h2, h3 {
line-height: 1.4 !important;
}
img.fluid {
width: 100% !important;
}
}
"""
)


def _address(*lines: str, name: str = NAME) -> str:
    return "\n".join([name, *lines])


def _flatten(html: str) -> str:
    """What extractBodyFromPayload() in scanner.js makes of an HTML-only email."""
    html = re.sub(r"(?is)<(style|script)[^>]*>.*?</\1>", "", html)
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html)).strip()


def _page(shop: str, *blocks: str) -> str:
    """An HTML email: nested tables, a style sheet and a link around everything."""
    rows = "".join(
        f'<tr><td style="padding:{n}px 0"><table role="presentation"><tr><td>'
        f'<a href="{link(shop, f"row{n}", 300, reveals_email=True)}">{block}</a>'
        "</td></tr></table></td></tr>"
        for n, block in enumerate(blocks)
    )
    return (
        "<!DOCTYPE html><html><head><style>td{font-family:Arial;color:#111}"
        "@media (max-width:480px){.col{width:100%!important}}</style></head><body>"
        f'<div style="display:none">{FILLER}</div><table width="100%">{rows}</table></body></html>'
    )


# ---------------------------------------------------------------------------
# Shapes
# ---------------------------------------------------------------------------


def apple(order: str) -> list[Email]:
    """Plain text with the number up front and the address below the items."""
    page = f"https://store.apple.com/xc/us/vieworder/{order}/{EMAIL}/"
    rule = "-" * 70
    shipping = f"Shipping Address\n{NAME}\n••••••••43\n\n" + "\n".join(HOME)

    def shipped(item: str, by: str) -> str:
        return (
            f"Apple Store\n\nOrder Number {order}\n{page}\n\nOrdered on September 14, 2026\n\n{rule}\n"
            f"Your shipment is on its way.\nYour items have shipped.\n{rule}\n{rule}\n"
            f"   Delivers Sep 16, 2026\n  by {by}\n Track Shipment\n{page}\n{rule}\n\n{item}\nQty 1\n\n"
            f"{shipping}\n\nCarrier Name\nUPS\nTracking Number\n1Z999AA10123456784\n{page}\n"
            f"Shipment Notifications\n{EMAIL}\n\nQuestions\nHow do I track my shipment?\n"
            "Visit online Order Status to view the most up-to-date status of your order."
        )

    who = "Apple Store <{}@orders.apple.com>"
    return [
        Email(
            "apple-1",
            "2026-09-14T22:10:00",
            who.format("your_order_US"),
            f"We're processing your order {order}",
            f"Order Number {order}\n{page}\nOrdered on Sep 14, 2026\n\n{rule}\nThank you for your order.\n"
            f"We’ll let you know when your items are on their way.\n{rule}\n\nItems to Be Shipped\n{rule}\n"
            "Shipment 1:\nShips: In Stock\nDelivers: Wed, Sep 16 by Express Delivery\nApple Pencil Pro\n"
            "$129.00\n1\n$129.00\nShipment 2:\nShips: In Stock\nDelivers: Wed, Sep 16 by Standard Delivery\n"
            f"Paperlike Screen Protector\n$44.95\n1\n$44.95\n\n{shipping}\nUnited States\n\nPayment\n{rule}\n"
            f"Billing Contact\n----------------------\n{NAME}\n••••••••43\n{EMAIL}\n\nBilling Address\n"
            + "-" * 34
            + "\n"
            + "\n".join(BILLING)
            + "\nUnited States\n\nSubtotal: $173.95\n\nFree Shipping: $0.00\n$t\next.orderTotalLabel: $183.52\n",
        ),
        Email(
            "apple-2",
            "2026-09-15T03:20:00",
            who.format("shipping_notification"),
            f"Your shipment is on its way. Order No. {order}",
            shipped("Apple Pencil Pro", "Express Delivery"),
        ),
        Email(
            "apple-3",
            "2026-09-15T15:30:00",
            who.format("shipping_notification"),
            f"Your shipment is on its way. Order No. {order}",
            shipped("Paperlike Screen Protector", "Standard Delivery"),
        ),
    ]


def filler_shop() -> list[Email]:
    """Thousands of invisible characters, then a few lines, with a link after each.

    The items are pictures, so only the store and the order number can be known.
    """
    shop, order = "service.nordhem.example", "27719043"
    who = "NORDHEM Customer Service <info@service.nordhem.example>"

    def mail(id: str, sent: str, subject: str, first: str, *lines: str) -> Email:
        parts = [first, "", FILLER, "", "NORDHEM", link(shop, id, reveals_email=True)]
        for n, line in enumerate(lines):
            parts += ["", line, link(shop, f"{id}{n}", reveals_email=True)]
        parts += ["", "ORDER DETAILS", "", "ORDER NUMBER", "", order, "", "CUSTOMER DETAILS", ""]
        parts += ["BILLING ADDRESS", "", _address(*HOME), "", "DELIVERY ADDRESS", ""]
        parts += [_address(*HOME).replace("\n", ""), "", "FOLLOW US @NORDHEM", link(shop, "ig")]
        return Email(id, sent, who, subject, "\n".join(parts))

    return [
        mail(
            "filler-1",
            "2026-10-01T18:00:00",
            "Thank you for your order",
            "We'll let you know when your order has been shipped",
            "WE HAVE RECEIVED YOUR ORDER",
            "Estimated Delivery:\nOctober 9, 2026 - October 14, 2026",
            "TRACK ORDER",
            "TOTAL incl. taxes\n63.00 USD",
        ),
        mail(
            "filler-2",
            "2026-10-07T22:16:00",
            "Your order has arrived",
            "It’s time to unbox your purchases",
            "YOUR ORDER HAS BEEN DELIVERED",
            "We hope you enjoy your new clothes. We will send you a separate email\nwith your receipt.",
            "To initiate an online return, please follow the steps in the return\nportal here",
        ),
    ]


def stub_shop() -> list[Email]:
    """The plain text only says to use another email program. The order is in the HTML."""
    shop, order = "t.harlowpike.example", "5641870023"
    who = "Harlow & Pike <CustomerCare@t.harlowpike.example>"

    def stub(subject: str) -> str:
        view = link(shop, subject, reveals_email=True)
        return (
            f"Subject Line: {subject}\n\nIt looks like your email client might not support HTML formatted email.\n\n"
            "Try opening this email in another email client.\n\n"
            f"Or, open the following link to view this email in a browser:\n{view}\n\n{'-' * 79}\n\n"
            "We respect your privacy, if this e-mail has been sent to you by error or you no longer wish to "
            f"receive email, open the following link in a browser to unsubscribe:\n{view}"
        )

    top = f"<p>Order Number: {order}</p><p>Order Placed: 10/12/2026</p>"
    item = "<p>Waxed Canvas Field Jacket</p><p>Color: Olive Size: M Quantity: 1</p>"
    to = "Ship To:<br>" + "<br>".join([NAME, *HOME])
    first, second = (
        f"Your order {order} at HarlowPike.example",
        f"Shipping confirmation for {order}",
    )
    return [
        Email(
            "stub-1",
            "2026-10-12T02:05:00",
            who,
            first,
            stub(first),
            _page(
                shop, "<h1>Your Order Confirmation</h1>", top, "ORDER DETAILS", item, "$248.00", to
            ),
        ),
        Email(
            "stub-2",
            "2026-10-13T18:45:00",
            who,
            second,
            stub(second),
            _page(shop, "<h1>Your Order Has Shipped</h1>", top, "TRACK MY ORDER", item, to),
        ),
    ]


def stub_shop_delivered() -> Email:
    """HTML only. The extension turns it into one long line."""
    shop = "harlowpike.example"
    return Email(
        "stub-3",
        "2026-10-16T16:20:00",
        "Harlow & Pike <CustomerCare@harlowpike.example>",
        "Dana, Your package has arrived",
        html=_page(
            shop,
            "IF YOU CANNOT VIEW THIS MESSAGE CLICK HERE",
            "<h1>Your Package Has Arrived</h1>",
            "Order Number: 5641870023 Order Placed: 10/12/2026",
            "Great news Dana,",
            "Your package has been delivered! Your package was delivered to: "
            "48 Marlowe St, Portland, ME 04101-2207",
            "To start a free return or exchange, click here.",
            "Package Details:",
            "Waxed Canvas Field Jacket",
            "Color: Olive Size: M Quantity: 1",
            f"If you have questions, call {PHONE}.",
        ),
    )


def marketplace() -> list[Email]:
    """A link of 400+ characters after every few words. The expected date is not the real one."""
    order = "4417730926"

    def lined(*lines: str) -> str:
        head = "Etsy 96 * { mso-line-height-rule: exactly\n!important; } td, p, span, div, h3 { font-family: Arial,\nSans-Serif !important; }"
        out = [lines[0], "", head, "", f"Etsy ( {link('ablink.account.etsy.com', lines[0])} )"]
        for n, line in enumerate(lines[1:]):
            url = link("ablink.account.etsy.com", f"{lines[0]}{n}", 470, reveals_email=True)
            out += [f"{line} (\n{url}\n)", ""]
        return "\n".join(out)

    item = "Vintage Walnut Serving Tray, Carved Handles, Danish Mid-Century..."
    seller = "MAREN\n\nHandpicked\nby\nMAREN"
    to = "\n\n".join(["to", NAME, HOME[0], "APT 5C", "Portland,\nME,\n04101,\nUS"])
    return [
        Email(
            "etsy-1",
            "2026-10-20T04:22:00",
            "Etsy Transactions <transaction@account.etsy.com>",
            f"Your Etsy Purchase from OldHarborFinds ({order})",
            lined(
                "Your purchase was\nsuccessful",
                f"Order\n#{order}",
                "Your\norder is in",
                "Estimated\ndelivery:\nNov 2-6",
                item,
                "Quantity:\n1",
                "Returns accepted within 14 days of delivery",
                seller,
                "Total\n$84.50",
                f"Shipping {to}",
            ),
        ),
        Email(
            "etsy-2",
            "2026-10-21T09:35:00",
            "Etsy Shipping Notifications <no-reply@account.etsy.com>",
            f"Your Etsy Order Shipped (Receipt #{order})",
            lined(
                "Your\norder shipped—let the countdown\nbegin",
                f"Order\n#{order}",
                "It’s\non the move",
                "Estimated\ndelivery:\nNov 2-6",
                "Track\norder",
                "Tracking number:\nLY000000000SE",
                "Etsy\ninvests in climate solutions",
                "A\nnote from the seller",
                seller,
                "OldHarborFinds",
                "In this\nshipment",
                item,
                "Quantity:\n1\nReturns accepted within 14 days of delivery",
                f"Shipped\n{to}",
            ),
        ),
        Email(
            "etsy-3",
            "2026-10-29T00:40:00",
            "Etsy Shipping Notifications <no-reply@account.etsy.com>",
            "It's here! Your order from OldHarborFinds has been delivered.",
            lined(
                "Dana,\nget excited to open your delivery from\nOldHarborFinds",
                f"Order\n#{order}",
                "Made\nit!",
                "Your order from\nOldHarborFinds was delivered on\nOct 28. Now go enjoy that special\nEtsy find.",
                "View order",
                "Tracking number:\nLY000000000SE",
                "In this\nshipment",
                item,
                "Quantity:\n1",
                "Returns accepted within 14 days of delivery",
                seller,
                f"Delivered\n{to}",
            ),
        ),
    ]


def css_shop() -> list[Email]:
    """A style sheet spelled out as text, before the first word for the customer."""
    shop = "tidewrought.example"
    who = "Tidewrought <hello@tidewrought.example>"
    customer = "\n".join([NAME, HOME[0], "5C", "Portland ME", "", "04101", "United States"])
    return [
        Email(
            "css-1",
            "2026-10-25T21:05:00",
            who,
            "Order #1048812 confirmed",
            f"{CSS}\nThanks for your purchase! We'll start getting your order\nready to be shipped.\n\n{FILLER[:300]}\n\n"
            f"( {link(shop, 'logo')} )\n\n******************\nOrder Confirmation\n******************\n\nHey\n\nDana,\n\n"
            "Please double\ncheck your address and order details as you can only make changes\nfor the next 30 minutes.\n\n"
            f"EDIT OR VIEW ORDER >\n( {link(shop, 'order', 900, reveals_email=True)} )\n\n------------------\n"
            "ORDER NO. #1048812\n------------------\n\n25 October, 2026\n\nItems ordered\n-------------\n\n"
            f"Hammered Signet Ring (Silver) - M\n( {link(shop, 'ring')} )\n\nM\n\nx 1\n\n$65.00\n\nTotal\n$71.99\n\n"
            f"Shipping Address\n----------------\n\n{customer}\nTel. +12075550143\n\nCustomer\n--------\n\n{customer}\n"
            f"Tel. +12075550143\n{EMAIL}\n\nNeed help?\nReturns\nInformation ( {link(shop, 'returns')} )",
        ),
        Email(
            "css-2",
            "2026-10-30T15:12:00",
            who,
            "Your order #1048812 has been delivered",
            f"{CSS}\nHey\n\nDana,\n\nGood news: your order was delivered today.\n\n( {link(shop, 'track', 600)} )\n\n"
            "ORDER NO. #1048812\n\nHammered Signet Ring (Silver) - M\n\nYou can send it back within 21 days of delivery.",
        ),
    ]


def store_receipt() -> Email:
    """A till receipt as one line, with the shop's address, card codes and tax tables."""
    return Email(
        "till-1",
        "2026-11-08T23:03:00",
        "Fernway <receipts@mail.fernway.example>",
        "Here's your Fernway receipt...",
        " "
        * 110
        + "Harborside 35 W 4th St Portland, ME 04101 207-555-0199 Trans: 48215 Date: 11/8/26 4:41 PM Store: 9001 "
        "Register # 7 Sales Associate: Test A Cashier: Test B Customer: Dana\n Whitfield Item Qty Price Amount "
        "ZZ001:quilted oven mitt in striped cotton ZZ1111ONE S 000000000017 1 24.00 22.00 Member Offer (2.00) "
        "ZZ002:the lakeside linen apron ZZ2222M 000000000024 1 40.00 40.00 Subtotal 62.00 Sales Tax 3.41 "
        "Total 65.41 "
        + "_" * 80
        + "TYPE: Sale\n"
        + " " * 27
        + "ACCT: VISA CREDIT "
        + "-" * 38
        + " CARD # ************0000 EXP **/** REF # AUTH # RESP 00 000001 00002T ISO 00 AID: Z0000000000000 "
        "TSI: 0000 ARC:00 CUR:0000 IAD: 0Z000000000000000000000000000000 00000000000000000000000000000000\n"
        "APPROVED No signature needed. I will pay the total above under my card agreement. "
        + "_"
        * 80
        + " Fernway takes back unused items\n         for a refund within 30 days of purchase. "
        "Bring this receipt. Sold Item Count = 2 Customer Copy",
    )


def amazon(id: str, sent: str, verb: str, what: str, order: str) -> Email:
    """Names the kinds of things in the package, never the things."""
    status = {
        "Ordered": "Thanks for your order, Dana!",
        "Shipped": "Dana, your package was shipped!",
    }
    sender = {"Ordered": "auto-confirm", "Shipped": "shipment-tracking"}
    progress = (
        f"https://www.amazon.com/progress-tracker/package?orderId={order}&{_token(order, 60)}"
    )
    return Email(
        id,
        sent,
        f"Amazon.com <{sender.get(verb, 'order-update')}@amazon.com>",
        f"{verb} {what}",
        "Your Orders\n\nhttps://www.amazon.com/gp/css/order-history?ref_=fed_yo_default\n\nThe Holiday Shop\n\n"
        "https://www.amazon.com/holiday?ref_=fed_holiday_default\n\nBuy Again\n\n"
        "https://www.amazon.com/gp/buyagain?ref_=fed_bia_default\n\n    "
        f"{status.get(verb, 'Dana, your package was delivered!')}\n\n"
        + (
            "Delivered today\n\nPackage was left in a secure location\n\n"
            if verb == "Delivered"
            else ""
        )
        + f"Dana - PORTLAND, ME\n\nOrder #\n{order}\n\nTrack package\n{progress}\n\n"
        "Return or replace items in Your Orders\nhttps://www.amazon.com/your-orders/orders?ref_=pdc_yo.\n\n"
        "©2026 Amazon.com, Inc. or its affiliates. Amazon.com, Inc. 1 Example Way, Seattle, WA 98101.",
    )


def gift() -> Email:
    """Sent to someone else, abroad."""
    shop = "lowenkaffee.example"
    return Email(
        "gift-1",
        "2026-11-12T10:00:00",
        "Lowen Coffee Gear <orders@lowenkaffee.example>",
        "Order confirmation",
        f"Hello Dana Whitfield,\n\nthank you for your order.\n\n{link(shop, 'top', reveals_email=True)}\n\n"
        "Order No. LC-2093\nOrder date: 12 November 2026\n\nHand Coffee Grinder, Walnut\n1 x $92.00\n\n"
        "Deliver to:\n"
        + "\n".join([GIFT_NAME, *GIFT])
        + "\nUnited Kingdom\n\nBill to:\n"
        + "\n".join([NAME, *BILLING])
        + "\n\nExpected delivery: 17 November 2026\n\n"
        "You can return unused items within 14 days of delivery.\n\n"
        f"Questions? Call {PHONE}.",
    )


def split_order() -> list[Email]:
    """One order in two packages. The first to arrive counts: too early beats too late."""
    shop, who = "juniperkitchen.example", "Juniper Kitchen <orders@juniperkitchen.example>"

    def mail(id: str, sent: str, subject: str, *blocks: str) -> Email:
        return Email(id, sent, who, subject, html=_page(shop, *blocks))

    return [
        mail(
            "split-1",
            "2026-11-02T12:00:00",
            "Thanks for your order, Dana!",
            "<h1>Thanks for your order, Dana!</h1>",
            "Order #JK-20418",
            "Placed November 2, 2026",
            "Enameled Dutch Oven, 5.5 qt $189.00",
            "Olive Wood Spoon Set $32.00",
            "Expected by November 9, 2026",
            "Free returns within 30 days of delivery.",
            "Shipping address: " + ", ".join([NAME, *HOME]),
        ),
        mail(
            "split-2",
            "2026-11-06T19:00:00",
            "Your Juniper Kitchen package was delivered",
            "<h1>Delivered</h1>",
            "Order #JK-20418",
            "Your package was delivered on November 6, 2026.",
            "Olive Wood Spoon Set",
        ),
        mail(
            "split-3",
            "2026-11-11T20:00:00",
            "Your Juniper Kitchen package was delivered",
            "<h1>Delivered</h1>",
            "Order #JK-20418",
            "Your package was delivered on November 11, 2026.",
            "Enameled Dutch Oven, 5.5 qt",
        ),
    ]


def _never() -> list[Order]:
    """Emails that Gmail files under Purchases, with nothing to send back."""
    apple_receipt = _page(
        "email.apple.com",
        "<h1>Credit Note</h1>",
        "Order ID: MMX0000000-1",
        f"Email Address: {EMAIL}",
        "AppleCare+ yearly plan -$30.00",
        "Billing and Payment<br>" + "<br>".join([NAME, *BILLING]),
    )
    return [
        Order(
            "receipt for an Apple service",
            [
                Email(
                    "never-1",
                    "2026-10-18T10:47:00",
                    "Apple <no_reply@email.apple.com>",
                    "Your receipt from Apple.",
                    html=apple_receipt,
                )
            ],
        ),
        Order(
            "digital download with a 13-digit number",
            [
                Email(
                    "never-2",
                    "2026-11-20T09:00:00",
                    "Polyforge Asset Store <no-reply@polyforge.example>",
                    "Thank you for your order 4102938475610",
                    f"Dear Dana Whitfield,\n\nOrder number: 4102938475610\n\n{link('polyforge.example', 'a')}\n\n"
                    "Low Poly Forest Pack (digital license)\n$14.99\n\nYour download is ready in My Assets.\n",
                )
            ],
        ),
        Order(
            "message from a seller",
            [
                Email(
                    "never-3",
                    "2026-10-22T22:46:00",
                    "eBay <ebay@ebay.com>",
                    "The seller has responded to your request",
                    html=_page(
                        "ebay.com",
                        "The seller has sent you a message",
                        "Hi Dana,",
                        'The seller has responded. Seller\'s message: "Hello, thank you for your message."',
                        "Request ID 5380000000",
                    ),
                )
            ],
        ),
    ]


ORDERS: list[Order] = [
    Order("apple", apple("W7714402918"), "2026-09-30", "W7714402918", "Pencil"),
    Order("filler", filler_shop(), "2026-11-06", "27719043", delivered="2026-10-07"),
    Order(
        "stub",
        [*stub_shop(), stub_shop_delivered()],
        "2026-11-15",
        "5641870023",
        "Field Jacket",
        delivered="2026-10-16",
    ),
    Order("etsy", marketplace(), "2026-11-11", "4417730926", "Walnut", delivered="2026-10-28"),
    Order("css", css_shop(), "2026-11-20", "1048812", "Signet Ring", delivered="2026-10-30"),
    Order("till receipt", [store_receipt()], "2026-12-08", "48215", "oven mitt"),
    Order(
        "amazon",
        [
            amazon(
                "amazon-1",
                "2026-11-14T18:00:00",
                "Ordered",
                "1 item: Kitchen",
                "112-5550001-0000001",
            ),
            amazon(
                "amazon-2",
                "2026-11-17T20:48:00",
                "Delivered",
                "1 item: Kitchen",
                "112-5550001-0000001",
            ),
        ],
        "2026-12-17",
        "112-5550001-0000001",
        delivered="2026-11-17",
    ),
    Order("gift", [gift()], "2026-12-01", "LC-2093", "Grinder"),
    Order("split", split_order(), "2026-12-06", "JK-20418", "Dutch Oven", delivered="2026-11-06"),
    Order(
        "amazon, vitamins and kitchen",
        [
            amazon(
                "amazon-3",
                "2026-11-16T06:48:00",
                "Shipped",
                "2 items: Vitamins, Kitchen",
                "112-5550002-0000002",
            )
        ],
        "2026-12-16",
        "112-5550002-0000002",
        known_gap="one grocery word in the subject drops the whole order",
    ),
    *_never(),
]


def all_emails() -> list[Email]:
    return [email for order in ORDERS for email in order.emails]
