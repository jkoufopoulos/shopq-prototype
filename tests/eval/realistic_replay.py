"""Send the realistic emails through the real API, with the AI's answers saved or live.

Saved answers are filed under a hash of everything the AI was asked. Change the
prompt, or what is cut from an email before the AI sees it, and there is no
answer for it anymore: record them again (tests/eval/record_realistic.py).
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from reclaim.api.middleware.user_auth import AuthenticatedUser, get_current_user
from reclaim.api.routes.extract import router
from tests.eval.realistic_emails import EMAIL, NAME, ORDERS, Email

ANSWERS = Path(__file__).parent / "fixtures" / "realistic-answers.json"
# What the server makes of each email on its own. The extension's tests start from this.
CARDS = Path(__file__).parent / "fixtures" / "realistic-cards.json"

AskAI = Callable[..., str]


def question_hash(prompt: str, system_instruction: str | None, response_schema: dict | None) -> str:
    asked = json.dumps([prompt, system_instruction, response_schema], sort_keys=True)
    return hashlib.sha256(asked.encode()).hexdigest()[:20]


def saved_answers(file: Path = ANSWERS) -> dict[str, str]:
    return json.loads(file.read_text())["answers"] if file.exists() else {}


def replay(answers: dict[str, str]) -> AskAI:
    def ask(prompt, counter_prefix="llm", system_instruction=None, response_schema=None):  # noqa: ARG001
        key = question_hash(prompt, system_instruction, response_schema)
        return answers[key]  # none: the pipeline reports a failed AI call, see run()

    return ask


@contextmanager
def answered_by(ask: AskAI) -> Iterator[None]:
    with (
        patch("reclaim.llm.retry.call_llm", ask),
        patch.dict("os.environ", {"RECLAIM_USE_LLM": "true"}),
        # One shopper's whole history is more than the server allows in a day.
        patch("reclaim.returns.extractor.record_llm_call"),
    ):
        yield


def send(batch: list[Email]) -> dict:
    """The server's response to one batch of emails."""
    # Not the whole app, whose rate limiter would count these requests.
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_current_user] = lambda: AuthenticatedUser("dana", EMAIL, NAME)
    emails = [email.as_request() for email in batch]
    response = TestClient(app).post("/api/extract", json={"emails": emails})
    response.raise_for_status()
    return response.json()


def run(ask: AskAI, batches: list[list[Email]]) -> list[dict]:
    """The server's response to each batch, without what differs on every run."""
    responses = []
    with answered_by(ask):
        for batch in batches:
            responses.append(send(batch))
            failed = [r["email_id"] for r in responses[-1]["results"] if r["retry_reason"]]
            assert not failed, (
                f"No answer from the AI for {', '.join(failed)}. If it is asked something new "
                "on purpose, run: PYTHONPATH=. python tests/eval/record_realistic.py"
            )

    for response in responses:
        for card in filter(None, (result["card"] for result in response["results"])):
            card["id"] = f"card-{card['source_email_ids'][0]}"
            for changing in ("created_at", "updated_at", "days_remaining"):
                del card[changing]
    return responses


def cards_by_order(ask: AskAI) -> list[dict]:
    """The cards of each order, as if every email came in a batch of its own."""
    orders = []
    for order in ORDERS:
        responses = run(ask, [[email] for email in order.emails])
        orders.append(
            {
                "name": order.name,
                "known_gap": order.known_gap,
                "expected": {
                    "return_by": order.return_by,
                    "number": order.number,
                    "item": order.item,
                    "delivered": order.delivered,
                },
                "cards": [response["results"][0]["card"] for response in responses],
            }
        )
    return orders
