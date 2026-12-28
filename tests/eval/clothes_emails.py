"""Two months of someone who buys a lot of clothes, many of them nearly the same.

The same dress in two sizes. A "Ribbed Tank" and a "Ribbed Tank Dress" from one
store, three days apart. The same top again two weeks later. Every order has to
be shown, once, with the date it can be sent back until.

The shopper, the orders and the products are invented; the stores with a rule in
config/merchant_rules.yaml are real, so that their rules are used. The emails
are as messy as those in realistic_emails.py.

`ORDERS` says what the shopper would expect to see. Used by
reclaim/tests/test_clothes_emails.py and extension/tests/unit/clothes.test.js.
"""

from __future__ import annotations

import random
from dataclasses import dataclass, field
from datetime import datetime, timedelta

from tests.eval.realistic_emails import (
    CSS,
    FILLER,
    HOME,
    NAME,
    PHONE,
    Email,
    Order,
    _address,
    _flatten,
    _page,
    amazon,
    link,
)

START = datetime(2026, 10, 20, 17, 0)


@dataclass
class Store:
    name: str
    sender: str
    days: int
    counts_from: str  # "order" or "delivery"
    number: str  # "#" is a digit
    layout: str  # see _render()
    line: list[str]  # products that sound alike
    says: str = ""  # what its emails say about returns
    shipping_emails_have_number: bool = True

    @property
    def domain(self) -> str:
        return self.sender.split("@")[1]


STORES = [
    Store(
        "ZARA",
        "noreply@zara.com",
        30,
        "delivery",
        "535########",
        "text",
        ["Ribbed Knit Midi Dress", "Ribbed Knit Mini Dress", "Ribbed Knit Top", "Knit Midi Skirt"],
    ),
    Store(
        "Aritzia",
        "orders@aritzia.com",
        30,
        "order",
        "2########",
        "html",
        [
            "Contour Ribbed Tank",
            "Contour Ribbed Tank Dress",
            "Contour Squareneck Tank",
            "Contour Longsleeve",
        ],
    ),
    Store(
        "Free People",
        "orders@freepeople.com",
        30,
        "delivery",
        "FP########",
        "css",
        [
            "Wildflowers Midi Dress",
            "Wildflowers Mini Dress",
            "Wildflowers Maxi Skirt",
            "Freshly Washed Tee",
        ],
    ),
    Store(
        "Nordstrom",
        "nordstrom@eml.nordstrom.com",
        45,
        "delivery",
        "8########",
        "stub",
        ["Satin Slip Dress", "Satin Slip Midi Dress", "Satin Slip Skirt", "Satin Cami"],
    ),
    Store(
        "lululemon",
        "hello@e.lululemon.com",
        30,
        "delivery",
        "c17#########",
        "filler",
        [
            'Soft High-Rise Pant 25"',
            'Soft High-Rise Pant 28"',
            "Soft High-Rise Short",
            "Soft Tank",
        ],
    ),
    Store(
        "Madewell",
        "madewell@e.madewell.com",
        30,
        "delivery",
        "3#########",
        "html",
        [
            "The Vintage Straight Jean",
            "The Vintage Straight Crop Jean",
            "The Vintage Wide-Leg Jean",
            "The Whisper Tee",
        ],
        shipping_emails_have_number=False,
    ),
    Store(
        "Everlane",
        "support@everlane.com",
        30,
        "order",
        "R#########",
        "text",
        ["The Box-Cut Tee", "The Box-Cut Tank", "The Box-Cut Pocket Tee", "The Way-High Jean"],
    ),
    Store(
        "Old Navy",
        "orders@email.oldnavy.com",
        30,
        "delivery",
        "1######",
        "stub",
        ["Fitted Crew Tee", "Fitted V-Neck Tee", "Fitted Tank", "High-Waisted Legging"],
    ),
    Store(
        "ASOS",
        "orders@asos.com",
        28,
        "delivery",
        "9########",
        "css",
        [
            "Bias Cut Satin Midi Skirt",
            "Bias Cut Satin Maxi Skirt",
            "Bias Cut Satin Cami Dress",
            "Oversized Blazer",
        ],
    ),
    Store(
        "Macy's",
        "customerservice@oes.macys.com",
        30,
        "order",
        "33########",
        "html",
        ["Lace Bralette", "Lace Longline Bralette", "Lace Bodysuit", "Lace-Trim Cami"],
    ),
    Store(
        "Marigold & Finch",
        "hello@marigoldfinch.example",
        14,
        "delivery",
        "1####",
        "css",
        ["Linen Wrap Dress", "Linen Wrap Top", "Linen Wide-Leg Pant", "Linen Wrap Midi Dress"],
        says="Returns are accepted within 14 days of delivery. Final sale items cannot be returned.",
    ),
    Store(
        "Sable Row",
        "orders@sablerow.example",
        21,
        "delivery",
        "SR-####",
        "filler",
        ["Cashmere Crewneck", "Cashmere V-Neck", "Cashmere Cardigan", "Cashmere Crewneck Dress"],
        says="Not quite right? Send it back within 21 days of delivery.",
        shipping_emails_have_number=False,
    ),
    Store(
        "Petal Street",
        "shop@petalstreet.example",
        30,
        "delivery",
        "########",
        "text",
        ["Bouquet Slip Dress", "Bouquet Wrap Dress", "Bouquet Mini Skirt", "Snack Bar Graphic Tee"],
        says="You have 30 days from delivery to return your order.",
    ),
]

COLORS = ["Black", "Ivory", "Olive", "Dusty Rose", "Navy", "Espresso"]


@dataclass
class Item:
    name: str
    color: str
    size: str
    price: str

    def __str__(self) -> str:
        return f"{self.name} {self.color} {self.size}"


@dataclass
class Purchase:
    """One order and the day of each thing that happens to it, counted from START."""

    store: Store
    items: list[Item]
    placed: int
    number: str
    expected: int | None = None  # the delivery day the store promises
    shipped: int | None = None
    delivered: list[int] = field(default_factory=list)  # two days: two packages
    says: str = ""
    cancelled: str | None = None  # the cancellation email
    hour: int = 0

    def emails(self, id: str) -> list[Email]:
        number = {
            "css": [f"ORDER NO. #{self.number}"],
            "filler": ["ORDER NUMBER", "", self.number],
        }.get(self.store.layout, [f"Order number: {self.number}"])
        later = number if self.store.shipping_emails_have_number else []
        policy = [text for text in (self.says or self.store.says,) if text]
        when = START + timedelta(days=self.placed)
        eta = [f"Estimated delivery: {_long(self.expected)}"] if self.expected else []
        out = [
            self._email(
                f"{id}-ordered",
                self.placed,
                ["Your order is confirmed", "Thanks for your order!", f"Order {self.number}"],
                ["Thank you for your order.", *number, f"Order date: {_us(when)}", *eta],
                self.items,
                policy,
            )
        ]
        packages = max(len(self.delivered), 1)
        for n in range(packages):
            part = self.items[n::packages]
            if self.shipped is not None:
                out.append(
                    self._email(
                        f"{id}-shipped{n or ''}",
                        self.shipped + n,
                        [
                            "Your order is on its way",
                            f"Shipped: {part[0].name}",
                            "Your package has shipped",
                        ],
                        [
                            *(
                                [f"Good news! Order {self.number} has shipped."]
                                if later
                                else ["Good news! Your order has shipped."]
                            ),
                            f"Tracking number: 1Z999AA1{_digits(id + str(n), 10)}",
                        ],
                        part,
                        [],
                    )
                )
            if self.delivered:
                out.append(
                    self._email(
                        f"{id}-delivered{n or ''}",
                        self.delivered[n],
                        [
                            "Delivered: your package has arrived",
                            "Your order was delivered",
                            f"It's here! {part[0].name}",
                        ],
                        [f"Your package was delivered on {_long(self.delivered[n])}.", *later],
                        part,
                        policy,
                    )
                )
        if self.cancelled:
            sent = when + timedelta(hours=20)
            subject = f"Your order {self.number} has been canceled"
            body = f"Hi Dana,\n\n{self.cancelled}\n\nOrder number: {self.number}"
            out.append(Email(f"{id}-cancelled", _iso(sent), self._sender, subject, body))
        return out

    @property
    def _sender(self) -> str:
        return f"{self.store.name} <{self.store.sender}>"

    def _email(self, id, day, subjects, lines, items, policy) -> Email:
        second = int(_digits(id, 4)) % 3600  # not all at once
        sent = START + timedelta(days=day, hours=self.hour, seconds=second)
        subject = subjects[int(_digits(id, 3)) % len(subjects)]
        # What else the store sells sounds just like what was bought.
        others = [n for n in self.store.line if n not in [i.name for i in self.items]][:2]
        text, html = _render(self.store, id, lines, items, policy, others)
        return Email(id, _iso(sent), self._sender, subject, text, html)

    @property
    def return_by(self) -> str:
        if self.store.counts_from == "order":
            day = self.placed
        else:
            day = min(self.delivered) if self.delivered else self.expected
        return (START + timedelta(days=day + self.store.days)).strftime("%Y-%m-%d")


def _iso(when: datetime) -> str:
    return when.strftime("%Y-%m-%dT%H:%M:%S")


def _long(day: int) -> str:
    when = START + timedelta(days=day)
    return f"{when:%A, %B} {when.day}, {when.year}"


def _us(when: datetime) -> str:
    return f"{when.month}/{when.day}/{when.year}"


def _digits(seed: str, length: int) -> str:
    return "".join(str(random.Random(seed).randrange(10 ** (length - 1), 10**length)))


def _number(store: Store, seed: str) -> str:
    chance = random.Random(f"{store.name}{seed}")
    return "".join(str(chance.randint(1, 9)) if c == "#" else c for c in store.number)


def _render(store: Store, id: str, lines, items, policy, others) -> tuple[str, str]:
    """The plain text and the HTML of an email in this store's style."""
    shop = store.domain
    also = "You may also like"
    to = ["Ship to:", NAME, *HOME]
    if store.layout == "text":
        rows = [f"{i.name}\nColor: {i.color}\nSize: {i.size}\nQty: 1   ${i.price}\n" for i in items]
        return "\n".join(
            [*lines, "", *rows, *policy, "", *to, "", also, *others, "", f"Questions? {PHONE}"]
        ), ""
    if store.layout == "filler":
        rows = [
            f"{i.name}\n( {link(shop, id + i.size)} )\n{i.color} / {i.size}\nx 1\n${i.price}\n"
            for i in items
        ]
        suggestions = [f"{n}\n( {link(shop, n)} )" for n in others]
        return "\n".join(
            [FILLER, "", *lines, "", *rows, *policy, "", *to, "", also.upper(), *suggestions]
        ), ""
    if store.layout == "css":
        rows = [
            f"{i.name} ({i.color}) - {i.size}\n( {link(shop, id + i.size)} )\n\nx 1\n\n${i.price}\n"
            for i in items
        ]
        return "\n".join(
            [CSS, "Hey", "", "Dana,", "", *lines, "", "Items", "-----", *rows, *policy, "", *to]
            + ["", also, "-" * 17, *others]
        ), ""

    table = "".join(
        f"<tr><td>{i.name}</td><td>Color: {i.color}<br>Size: {i.size}</td><td>Qty 1</td>"
        f"<td>${i.price}</td></tr>"
        for i in items
    )
    html = _page(
        shop,
        *lines,
        f"<table>{table}</table>",
        *policy,
        "Ship to:<br>" + _address(*HOME).replace("\n", "<br>"),
        f"<h3>{also}</h3>" + "<br>".join(others),
    )
    if store.layout == "stub":
        return f"View this email in your browser:\n{link(shop, id)}", html
    return _flatten(html), html


def _item(store: Store, which: int, color: int, size: str) -> Item:
    price = f"{20 + int(_digits(store.line[which] + 'price', 3)) % 180}.00"
    return Item(store.line[which], COLORS[color % len(COLORS)], size, price)


def _regular(first: int, store: Store) -> list[tuple[str, Purchase]]:
    """Six orders from one store. Each sounds like another one."""

    def buy(what: str, items, placed: int, **days) -> tuple[str, Purchase]:
        placed += first
        shifted = {
            name: [placed + d for d in value] if isinstance(value, list) else placed + value
            for name, value in days.items()
        }
        name = f"{store.name}: {what}"
        return name, Purchase(store, items, placed, _number(store, what), **shifted)

    dress = _item(store, 0, first, "S")
    return [
        buy("the first", [dress], 0, expected=6, shipped=1, delivered=[4]),
        buy(
            "the same in another size",
            [_item(store, 0, first, "M")],
            1,
            expected=5,
            shipped=2,
            delivered=[7],
        ),
        buy(
            "one that sounds like it",
            [_item(store, 1, first, "S")],
            3,
            expected=5,
            shipped=1,
            delivered=[4],
        ),
        buy(
            "another color, and one more thing",
            [_item(store, 0, first + 1, "S"), _item(store, 2, first, "S")],
            6,
            expected=7,
            shipped=2,
        ),
        buy("exactly the first again", [dress], 12, expected=5, shipped=1, delivered=[6]),
        buy(
            "two that sound alike",
            [_item(store, 1, first, "M"), _item(store, 3, first, "M")],
            16,
            expected=8,
        ),
    ]


def _store(name: str) -> Store:
    return next(store for store in STORES if store.name == name)


def _special() -> list[Order]:
    zara, boutique, macys = _store("ZARA"), _store("Marigold & Finch"), _store("Macy's")
    nordstrom, aritzia, petal = _store("Nordstrom"), _store("Aritzia"), _store("Petal Street")
    holiday = Store(
        "Corvane",
        "orders@corvane.example",
        30,
        "delivery",
        "CV#####",
        "html",
        ["Pleated Midi Skirt", "Pleated Maxi Skirt", "Pleated Mini Skirt", "Mohair Sweater"],
        says="Holiday returns: orders placed October 15 - December 24 can be returned until "
        "January 31, 2027.",
    )
    outlet = Store(
        "Corvane Outlet",
        "orders@outlet.corvane.example",
        30,
        "delivery",
        "CO#####",
        "text",
        ["Pleated Midi Skirt", "Pleated Maxi Skirt", "Mohair Sweater", "Mohair Cardigan"],
    )

    def order(name: str, purchase: Purchase, **expect) -> Order:
        id = name.replace(" ", "_").replace(",", "")
        expect = {"return_by": purchase.return_by, **expect}
        if not expect["return_by"]:
            return Order(name, purchase.emails(id), known_gap=expect.get("known_gap"))
        return Order(
            name,
            purchase.emails(id),
            number=purchase.number,
            item=purchase.items[0].name,
            **expect,
        )

    def buy(store: Store, what: str, items, placed, **more) -> Purchase:
        return Purchase(store, items, placed, _number(store, what), **more)

    both_sizes = [_item(nordstrom, 0, 2, "S"), _item(nordstrom, 0, 2, "M")]
    cancelled = "Your order has been canceled. You have not been charged."
    one_missing = (
        "Unfortunately one item in your order has been canceled because it is out of stock: "
        "{}. The rest of your order will ship as planned."
    )
    orders = [
        order(
            "two sizes in one order",
            buy(
                nordstrom,
                "both",
                both_sizes,
                30,
                expected=35,
                shipped=31,
                delivered=[34],
            ),
        ),
        order(
            "two packages",
            buy(
                nordstrom,
                "split",
                [_item(nordstrom, 1, 3, "S"), _item(nordstrom, 2, 3, "S")],
                38,
                expected=44,
                shipped=39,
                delivered=[42, 45],
            ),
        ),
        order(
            "a holiday date",
            buy(
                holiday,
                "a",
                [_item(holiday, 0, 0, "S")],
                20,
                expected=25,
                shipped=21,
                delivered=[24],
            ),
            return_by="2027-01-31",
        ),
        order(
            "a holiday date, nearly the same skirt",
            buy(holiday, "b", [_item(holiday, 1, 0, "S")], 21, expected=26, shipped=22),
            return_by="2027-01-31",
        ),
        order(
            "final sale",
            buy(
                outlet,
                "a",
                [_item(outlet, 2, 0, "M")],
                25,
                expected=30,
                shipped=26,
                delivered=[29],
                says="FINAL SALE. This order cannot be returned or exchanged.",
            ),
            return_by=None,
            known_gap="nothing remembers that an order is final sale",
        ),
        order(
            "cancelled, small shop",
            buy(
                boutique,
                "gone",
                [_item(boutique, 0, 4, "L")],
                33,
                expected=38,
                cancelled=cancelled,
            ),
            return_by=None,
        ),
        order(
            "ordered again after it was cancelled",
            buy(
                boutique,
                "again",
                [_item(boutique, 0, 4, "L")],
                35,
                expected=40,
                shipped=36,
                delivered=[39],
            ),
        ),
        order(
            "cancelled, long number",
            buy(macys, "gone", [_item(macys, 0, 3, "M")], 33, expected=38, cancelled=cancelled),
            return_by=None,
        ),
        order(
            "cancelled, Zara",
            buy(zara, "gone", [_item(zara, 1, 5, "S")], 34, expected=39, cancelled=cancelled),
            return_by=None,
        ),
        order(
            "one of two items cancelled",
            buy(
                aritzia,
                "part",
                [_item(aritzia, 0, 5, "S"), _item(aritzia, 3, 5, "S")],
                34,
                expected=40,
                cancelled=one_missing.format(aritzia.line[3]),
            ),
        ),
        order(
            "ordered weeks ahead",
            buy(
                petal,
                "preorder",
                [_item(petal, 1, 3, "M")],
                5,
                expected=40,
                shipped=36,
                delivered=[41],
            ),
        ),
        # Small shops all start counting at 1001.
        *(
            order(
                f"order 1187 of {shop}",
                Purchase(
                    Store(
                        shop,
                        f"orders@{shop.lower()}.example",
                        30,
                        "delivery",
                        "",
                        "html",
                        [product, "Gift Card"],
                    ),
                    [Item(product, "Ivory", "M", "88.00")],
                    placed,
                    "1187",
                    expected=placed + 6,
                    shipped=placed + 1,
                    delivered=[] if gone else [placed + 5],
                    cancelled=gone,
                ),
                **({"return_by": None} if gone else {}),
            )
            for shop, product, placed, gone in [
                ("Thistle", "Eyelet Prairie Dress", 26, None),
                ("Larkspur", "Eyelet Prairie Blouse", 28, None),
                ("Bramble", "Eyelet Prairie Skirt", 30, cancelled),
            ]
        ),
        *(
            order(
                f"same store, same evening, {color}",
                buy(
                    zara,
                    color,
                    [Item("Basic Cotton Tee", color, "S", "14.90")],
                    40,
                    hour=n,
                    expected=45,
                    shipped=41,
                    delivered=[44 + n],
                ),
            )
            for n, color in enumerate(["White", "Black", "Ecru"])
        ),
    ]

    def day(n: int) -> str:
        return _iso(START + timedelta(days=n, hours=-3))

    # Amazon says what kinds of things were bought, not what they are.
    for name, what, number, placed, arrived in [
        ("Amazon, clothes", "2 items: Dresses, Tops", "112-5550101-0000101", 22, 25),
        ("Amazon, the same again", "2 items: Dresses, Tops", "112-5550102-0000102", 24, 28),
        ("Amazon, more", "5 items: Tops, Hosiery, and more", "112-5550103-0000103", 27, 29),
        ("Amazon, with vitamins", "2 items: Vitamins, Swimwear", "112-5550104-0000104", 31, 33),
    ]:
        id = name.replace(" ", "_").replace(",", "")
        orders.append(
            Order(
                name,
                [
                    amazon(f"{id}-ordered", day(placed), "Ordered", what, number),
                    amazon(f"{id}-delivered", day(arrived), "Delivered", what, number),
                ],
                (START + timedelta(days=arrived + 30)).strftime("%Y-%m-%d"),
                number,
                what.split(": ")[1].split(",")[0],
            )
        )
    return orders


def _never() -> list[Order]:
    """Mail about clothes that were not bought. Gmail files some of it under Purchases."""
    out = []
    for n, store in enumerate(STORES):
        subject, text = [
            ("Back in stock: {}", "The {} you wanted is back in your size. Shop now."),
            ("You left something behind", "Your {} is still in your bag. Check out now for $49."),
            ("How is your {}?", "Tell others what you think. Rate your {} from 1 to 5 stars."),
            ("Price drop: {}", "The {} on your wish list is now 30% off. Order today."),
        ][n % 4]
        email = Email(
            f"ad-{n}",
            _iso(START + timedelta(days=9 + 3 * n, hours=2)),
            f"{store.name} <{store.sender}>",
            subject.format(store.line[0]),
            f"{text.format(store.line[0])}\n\nUnsubscribe: {link(store.domain, 'bye', 80)}",
        )
        out.append(Order(f"ad: {email.subject} ({store.name})", [email]))
    return out


def _all() -> list[Order]:
    out = []
    for n, store in enumerate(STORES):
        for i, (name, purchase) in enumerate(_regular(n * 2, store)):
            out.append(
                Order(
                    name,
                    purchase.emails(f"s{n}o{i}"),
                    purchase.return_by,
                    purchase.number,
                    purchase.items[0].name,
                )
            )
    return [*out, *_special(), *_never()]


ORDERS: list[Order] = _all()


def all_emails() -> list[Email]:
    """Oldest first."""
    return sorted((email for order in ORDERS for email in order.emails), key=lambda e: e.sent)
