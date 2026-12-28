"""What the server makes of the emails in clothes_emails.py, for the extension's tests.

The server joins emails of one order that arrive together, so its answers are
saved for the groups of emails that the extension really sends.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

from tests.eval.clothes_emails import ORDERS, all_emails
from tests.eval.realistic_replay import AskAI, run

FIXTURES = Path(__file__).parent / "fixtures"
ANSWERS = FIXTURES / "clothes-answers.json"
CARDS = FIXTURES / "clothes-cards.json"
SHOPPER = Path(__file__).parents[2] / "extension" / "tests" / "unit" / "clothes-shopper.js"


def shopper() -> dict:
    """The emails as Gmail has them, and what should come of them."""
    return {
        "emails": [
            {
                "id": email.id,
                "sent": email.sent,
                "from": email.sender,
                "subject": email.subject,
                # The extension reads only cancellations itself.
                "body": email.text if email.id.endswith("-cancelled") else "",
                # Gmail often files cancellations elsewhere.
                "purchase": not email.id.endswith("-cancelled") or "small_shop" in email.id,
            }
            for email in all_emails()
        ],
        "orders": [
            {
                "name": order.name,
                "emails": [email.id for email in order.emails],
                "return_by": order.return_by,
                "number": order.number,
                "item": order.item,
                "known_gap": order.known_gap,
            }
            for order in ORDERS
        ],
    }


def groups_sent_by_the_extension() -> list[list[str]]:
    done = subprocess.run(["node", str(SHOPPER)], capture_output=True, text=True, check=True)
    return json.loads(done.stdout)


def cards(ask: AskAI, groups: list[list[str]]) -> dict[str, dict]:
    """The cards the server returns for each group, by the email they came from."""
    emails = {email.id: email for email in all_emails()}
    responses = run(ask, [[emails[id] for id in group] for group in groups])
    return {
        " ".join(group): {
            result["email_id"]: {k: v for k, v in result["card"].items() if v is not None}
            for result in response["results"]
            if result["success"]
        }
        for group, response in zip(groups, responses, strict=True)
    }
