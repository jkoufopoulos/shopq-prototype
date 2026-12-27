"""The part of an order email worth reading, without the customer in it.

Order emails are mostly tracking links, invisible filler and style sheets. Only
the first few thousand characters are read, so all of that has to go first, or
the order itself is cut off. Links also hide the customer's email address.
"""

from __future__ import annotations

import re

# Soft hyphens, joiners and other characters that pad the preview in an inbox.
_INVISIBLE = re.compile(
    "[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]"
)

_CSS_COMMENT = re.compile(r"/\*.{0,2000}?\*/", re.DOTALL)
# "th, td.wide {color: red}", with a selector of up to a few lines.
_CSS_RULE = re.compile(
    r"(?:^[^\n{}]{0,200},[ \t]*\n){0,20}[^\n{}]{0,120}\{(?P<block>[^{}]*)\}", re.MULTILINE
)
_CSS_PROPERTY = re.compile(r"\s*-?[a-z][a-z-]*\s*:")

# A link becomes this character first, so that no pattern has to read a link twice.
_L = "\x00"
_LINK = re.compile(r"(?:https?://|\bwww\.)[^\s<>\"\])]+", re.IGNORECASE)
_MARKDOWN_LINK = re.compile(rf"\[([^\[\]\n]{{0,300}})\]\({_L}\)")
_LINK_IN_BRACKETS = re.compile(rf"[(<\[]\s{{0,20}}{_L}\s{{0,20}}[)>\]]")

_SPACES = re.compile(r"[^\S\n]+")
_LONG_RULE = re.compile(r"([-=*_~•])\1{3,}")


def _remove_css(rule: re.Match[str]) -> str:
    """Remove a style rule, but not "Sweater {Size: M, Color: Red}"."""
    block = rule["block"]
    is_css = (
        not block.strip()
        or "!important" in block
        or (_CSS_PROPERTY.match(block) and (";" in block or "," not in block))
    )
    return "" if is_css else rule[0]


def readable_text(body: str | None) -> str:
    """The words in an email, without links, style sheets and invisible characters."""
    if not body:
        return ""
    text = _INVISIBLE.sub("", body).replace(_L, "")
    if "{" in text:
        text = _CSS_COMMENT.sub("", text)
        for _ in range(3):  # rules inside @media, then @media itself
            text = _CSS_RULE.sub(_remove_css, text)
    text = _LINK.sub(_L, text)
    text = _MARKDOWN_LINK.sub(r"\1", text)
    text = _LINK_IN_BRACKETS.sub(" ", text).replace(_L, " ")
    text = _LONG_RULE.sub(r"\1\1\1", text)
    text = "\n".join(_SPACES.sub(" ", line).strip() for line in text.splitlines())
    return re.sub(r"\n{3,}", "\n\n", text).strip()


_ONLY_FOR_HTML = re.compile(
    r"\bnot support\w*[^.\n]{0,40}\bhtml\b|\bhtml\b[^.\n]{0,40}\bnot support"
    r"|\b(?:enable|turn on|requires?)\b[^.\n]{0,20}\bhtml\b"
    r"|\bview (?:this|the|your) (?:e-?mail|message)\b[^.\n]{0,20}\bbrowser\b",
    re.IGNORECASE,
)


def may_point_to_html(text: str) -> bool:
    """Whether a plain text part might only say to look at the HTML part instead."""
    return len(text) < 800 and bool(_ONLY_FOR_HTML.search(text))


# ---------------------------------------------------------------------------
# Who the email was sent to
# ---------------------------------------------------------------------------

_POSTCODE = re.compile(
    r"\b\d{5}(?:-\d{4})?\b"  # US
    r"|\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b"  # UK
    r"|\b[A-Z]\d[A-Z] ?\d[A-Z]\d\b"  # Canada
    r"|\b(?:NSW|VIC|QLD|WA|SA|TAS|ACT|NT)\s+\d{4}\b"  # Australia
    r"|\b[A-Z]\d[\dW] ?[A-Z\d]{4}\b"  # Ireland
)
_ADDRESS_TITLE = re.compile(
    r"\b(?:(?:shipping|billing|delivery|mailing)\s+(?:address|contact|to|details|information)"
    r"|(?:ship(?:s|ped|ping)?|deliver(?:y|ed|ing)?|bill(?:ed)?|sen[dt]|sold)\s+to|customer)\b"
    r"[\s:|*=-]{0,20}",
    re.IGNORECASE,
)
_MONTH = (
    r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?"
    r"|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?"
)
_UNIT = r"(?:apt|apartment|unit|suite|ste|flat|floor|fl|#)\.?"
_HOUSE_NUMBER = re.compile(rf"(?<!\d)\d{{1,6}}[A-Za-z]?\s+(?!{_MONTH})(?=\S)", re.IGNORECASE)
_NOT_A_HOUSE_NUMBER = re.compile(rf"\b(?:{_MONTH}|{_UNIT})\s*$|#$", re.IGNORECASE)
_STREET = re.compile(
    r"[^\n]{0,60}?(?:\b|(?<=\d))(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr"
    r"|court|ct|way|place|pl|terrace|highway|hwy)(?:\b|(?=[A-Z]))"
    r"|[^\n]{0,60}?(?:Street|Avenue|Road|Lane|Drive)(?=[A-Z])",
    re.IGNORECASE,
)
_ENDS_IN_STATE_AND_ZIP = re.compile(r"\b[A-Z]{2},?\s+\d{5}(?:-\d{4})?$")
_ABOUT_THE_ORDER = re.compile(
    r"[$€£]|\b(?:qty|quantity|size|items?|order|sku|total|price|days?|within|returns?|refund"
    r"|arriv\w*|deliver\w*|estimated|expected|policy|pack)\b|\b\d+ ?x\b|\bx ?\d{1,2}\b",
    re.IGNORECASE,
)
_LONGEST_NAME = 120
_LONGEST_ADDRESS = 280
_EMAIL_ADDRESS = re.compile(
    r"(?<![\w.%+-])[\w.+-]{1,64}(?:@|%40)[\w-]{1,63}(?:\.[\w-]{1,63}){1,5}", re.IGNORECASE
)
_HIDDEN_DIGITS = re.compile(r"(?:[•*]{3,}\s*|\bending (?:in|with)\s+)\d{2,4}\b", re.IGNORECASE)


def _find_address(text: str) -> tuple[int, int] | None:
    """Where the first address in the text starts and ends, with the name if that's in front.

    Dates, items and policies can be between the title and the address, and have to stay.
    """
    found = []
    for number in _HOUSE_NUMBER.finditer(text):
        postcode = _POSTCODE.search(text, number.end())
        if not postcode:
            break
        address = text[number.start() : postcode.end()]
        if _NOT_A_HOUSE_NUMBER.search(text[: number.start()]) or _ABOUT_THE_ORDER.search(address):
            continue
        if _STREET.match(text, number.end()):
            found = [(number.start(), postcode.end())]
            break
        if _ENDS_IN_STATE_AND_ZIP.search(address):
            found.append((number.start(), postcode.end()))
    if not found:
        return None
    start, end = found[0]
    name = re.sub(rf"\b{_UNIT}\s*\w{{1,5}}\b", "", text[:start], flags=re.IGNORECASE)
    if (
        len(name) <= _LONGEST_NAME
        and not re.search(r"\d", name)
        and not _ABOUT_THE_ORDER.search(name)
    ):
        start = 0
    return start, end


def _hide_addresses(text: str) -> str:
    """Replace the addresses that follow "Shipping address", "Bill to" and the like."""
    parts, done = [], 0
    for title in _ADDRESS_TITLE.finditer(text):
        if title.end() < done:
            continue
        found = _find_address(text[title.end() : title.end() + _LONGEST_ADDRESS])
        if found:
            start, end = (title.end() + position for position in found)
            parts += [text[done:start], "[ADDRESS]"]
            done = end
    return "".join([*parts, text[done:]])


_GREETING = r"(?:thanks|thank you|news|hi|hello|hey|dear|welcome|congratulations|congrats)"
_NAME_SUFFIXES = {"jr", "sr", "ii", "iii", "iv", "phd", "md"}


def hide_customer(text: str, name: str | None = None) -> str:
    """Remove the customer's name and the address blocks from an email.

    To be used on the whole text: a block that was cut in half is not found.
    redact_pii() still has to run after it, for phone numbers and the like.
    Not on the subject though: there it would hide order numbers.

    Args:
        text: Subject or readable_text() of an email
        name: The customer's full name, as on their Google account
    """
    text = _hide_addresses(text)
    text = _HIDDEN_DIGITS.sub("[HIDDEN]", text)
    text = _EMAIL_ADDRESS.sub("[EMAIL]", text)

    names = [n for n in (name or "").split() if n.strip(".,").lower() not in _NAME_SUFFIXES]
    if len(names) > 1:
        # A last name on its own can be a brand (Levi, Ford, Coach), so it stays.
        first, last = re.escape(names[0]), re.escape(names[-1])
        # Accounts and orders don't always both have the middle names.
        middle = "".join(rf"(?:{re.escape(n)}\s+)?" for n in names[1:-1]) or r"(?:[A-Z]\.?\s+)?"
        text = re.sub(rf"\b{first}\s+{middle}{last}\b", "[NAME]", text, flags=re.IGNORECASE)
    if names and len(names[0]) > 1:
        # Only where a customer is addressed, because "Rose" can be a color as well:
        # "Rose, your order", "Great news Rose!", "Thanks Rose", "Rose's order", "Rose - PORTLAND"
        first = "|".join(re.escape(n) for n in (names[0], names[0].title(), names[0].upper()))
        text = re.sub(
            rf"\b(?:{first})\b(?=\s*[,!]|\s+[-–—]\s+[A-Z]{{3}}"
            r"|['’]s\s+(?:order|package|purchase|delivery|shipment|account)\b)"
            rf"|(?<=, )(?:{first})$|^(?:{first})$",
            "[NAME]",
            text,
            flags=re.MULTILINE,
        )
        text = re.sub(rf"\b((?i:{_GREETING}),?\s+)(?:{first})\b", r"\1[NAME]", text)
    return text
