"""Two months of a shopper who buys a lot of clothes, through the whole server.

What the shopper sees is checked in extension/tests/unit/clothes.test.js, which
starts from what the server makes of the emails. That is checked here.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import yaml

from tests.eval import clothes_replay
from tests.eval.clothes_emails import STORES
from tests.eval.realistic_emails import PRIVATE
from tests.eval.realistic_replay import replay, saved_answers

RULES = Path(__file__).parents[2] / "config" / "merchant_rules.yaml"


@pytest.fixture(scope="module")
def replayed() -> dict:
    asked: list[str] = []
    answer = replay(saved_answers(clothes_replay.ANSWERS))

    def ask(prompt, *args, **kwargs):
        asked.append(prompt)
        return answer(prompt, *args, **kwargs)

    saved = json.loads(clothes_replay.CARDS.read_text())
    groups = [group.split() for group in saved["cards"]]
    return {"saved": saved, "cards": clothes_replay.cards(ask, groups), "asked": asked}


def test_the_extension_is_tested_with_what_the_server_sends_now(replayed):
    now = {**clothes_replay.shopper(), "cards": replayed["cards"]}
    assert now == replayed["saved"], "Run: PYTHONPATH=. python tests/eval/record_realistic.py"


def test_the_ai_is_not_told_who_the_customer_is(replayed):
    asked = "\n".join(replayed["asked"]).lower()
    assert [detail for detail in PRIVATE if detail.lower() in asked] == []


@pytest.mark.parametrize("store", STORES, ids=lambda store: store.name)
def test_the_expected_dates_follow_the_stores_rule(store):
    if store.says:
        pytest.skip("its emails say it")
    merchants = yaml.safe_load(RULES.read_text())["merchants"]
    rule = merchants[".".join(store.domain.split(".")[-2:])]
    assert (rule["days"], rule["anchor"]) == (store.days, store.counts_from)
