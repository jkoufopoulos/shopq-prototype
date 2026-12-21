"""
Prompt loader — single source of truth for LLM prompt content.

Prompts live as plain-text files under reclaim/llm/prompts/<category>/<name>.txt
so prompt changes show up as content diffs in review, separate from the
business logic (classifier.py, field_extractor.py) that sends them.
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

_PROMPTS_DIR = Path(__file__).parent


@lru_cache(maxsize=None)
def load_prompt(category: str, name: str) -> str:
    """
    Load a prompt's text content.

    Args:
        category: Subdirectory under reclaim/llm/prompts/ (e.g. "classifier").
        name: File stem under that subdirectory (e.g. "system_instruction").

    Returns:
        The file's full text content.

    Raises:
        FileNotFoundError: If no such prompt file exists.
    """
    path = _PROMPTS_DIR / category / f"{name}.txt"
    return path.read_text(encoding="utf-8")
