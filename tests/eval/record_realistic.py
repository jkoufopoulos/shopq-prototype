#!/usr/bin/env python3
"""
Ask the live AI about the realistic emails and save its answers for the tests.

Needed after a change to a prompt, the model, or what is cut from an email
before the AI sees it. Costs about a cent. Read the diff before you commit it:
the tests check the answers, but only for what they know to look for.

Usage:
    PYTHONPATH=. python tests/eval/record_realistic.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))

from reclaim.infrastructure.settings import GEMINI_MODEL
from reclaim.llm.retry import call_llm
from tests.eval.realistic_replay import ANSWERS, CARDS, cards_by_order, question_hash


def main() -> None:
    answers: dict[str, str] = {}

    def ask(prompt, counter_prefix="llm", system_instruction=None, response_schema=None):
        answer = call_llm(prompt, counter_prefix, system_instruction, response_schema)
        answers[question_hash(prompt, system_instruction, response_schema)] = answer
        return answer

    cards = cards_by_order(ask)
    saved = {"model": GEMINI_MODEL, "answers": dict(sorted(answers.items()))}
    ANSWERS.write_text(json.dumps(saved, indent=1, ensure_ascii=False) + "\n")
    CARDS.write_text(json.dumps(cards, indent=1, ensure_ascii=False) + "\n")
    print(f"Saved {len(answers)} answers from {GEMINI_MODEL}")


if __name__ == "__main__":
    main()
