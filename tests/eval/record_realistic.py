#!/usr/bin/env python3
"""
Ask the live AI about the made-up emails and save its answers for the tests.

Needed after a change to a prompt, the model, or what is cut from an email
before the AI sees it. Asks only what has no saved answer yet; with --all,
everything again. Read the diff before you commit it: the tests check the
answers, but only for what they know to look for.

Usage:
    PYTHONPATH=. python tests/eval/record_realistic.py [--all]
"""

from __future__ import annotations

import json
import random
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))

from reclaim.infrastructure.settings import GEMINI_MODEL
from reclaim.llm.retry import call_llm
from tests.eval import clothes_emails, clothes_replay, realistic_emails, realistic_replay
from tests.eval.realistic_replay import AskAI, question_hash

AT_ONCE = 6
TRIES = 12


def _ask_patiently(*question) -> str:
    for attempt in range(TRIES):
        try:
            return call_llm(*question)
        except Exception as error:
            if "429" not in str(error) or attempt == TRIES - 1:
                raise
            time.sleep(random.uniform(2, 6 + 2 * attempt))
    raise AssertionError("unreachable")


class Recorder:
    """Answers from the file if they are there, or else from the live AI."""

    def __init__(self, file: Path):
        saved = json.loads(file.read_text()) if file.exists() else {}
        reusable = saved.get("model") == GEMINI_MODEL and "--all" not in sys.argv
        self.file = file
        self.saved: dict[str, str] = saved["answers"] if reusable else {}
        self.used: dict[str, str] = {}
        self.new = 0

    def ask(self, prompt, counter_prefix="llm", system_instruction=None, response_schema=None):
        key = question_hash(prompt, system_instruction, response_schema)
        if key not in self.saved:
            self.saved[key] = _ask_patiently(
                prompt, counter_prefix, system_instruction, response_schema
            )
            self.new += 1
        self.used[key] = self.saved[key]
        return self.saved[key]

    def write(self) -> None:
        _write(self.file, {"model": GEMINI_MODEL, "answers": dict(sorted(self.used.items()))})
        print(f"{self.file.name}: {len(self.used)} answers, {self.new} new")


def _write(file: Path, content) -> None:
    file.write_text(json.dumps(content, indent=1, ensure_ascii=False) + "\n")


def _ask_about_each(emails: list, ask: AskAI) -> None:
    """Several at once. The questions do not depend on how emails are grouped."""
    with ThreadPoolExecutor(AT_ONCE) as pool, realistic_replay.answered_by(ask):
        list(pool.map(realistic_replay.send, [[email] for email in emails]))


def main() -> None:
    recorder = Recorder(realistic_replay.ANSWERS)
    _ask_about_each(realistic_emails.all_emails(), recorder.ask)
    _write(realistic_replay.CARDS, realistic_replay.cards_by_order(recorder.ask))
    recorder.write()

    recorder = Recorder(clothes_replay.ANSWERS)
    shopper = clothes_replay.shopper()
    _write(clothes_replay.CARDS, shopper)
    _ask_about_each(clothes_emails.all_emails(), recorder.ask)
    recorder.write()  # the slow part; keep it if the next step fails
    groups = clothes_replay.groups_sent_by_the_extension()
    _write(clothes_replay.CARDS, {**shopper, "cards": clothes_replay.cards(recorder.ask, groups)})


if __name__ == "__main__":
    main()
