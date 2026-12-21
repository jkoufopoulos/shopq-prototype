"""Tests for the prompt loader."""

from __future__ import annotations

import pytest

from reclaim.llm.prompts import _PROMPTS_DIR, load_prompt


@pytest.fixture
def fixture_prompt():
    """Write a real prompt file under a throwaway category; clean up after."""
    category_dir = _PROMPTS_DIR / "_test_fixture"
    category_dir.mkdir(exist_ok=True)
    path = category_dir / "sample.txt"
    path.write_text("original content", encoding="utf-8")
    load_prompt.cache_clear()
    yield path
    load_prompt.cache_clear()
    path.unlink(missing_ok=True)
    category_dir.rmdir()


def test_load_prompt_reads_file_content(fixture_prompt):
    # fixture_prompt ensures the test file exists via its side effect (cleanup teardown)
    assert load_prompt("_test_fixture", "sample") == "original content"
    assert fixture_prompt.read_text() == "original content"


def test_load_prompt_missing_file_raises():
    with pytest.raises(FileNotFoundError):
        load_prompt("_does_not_exist", "also_missing")


def test_load_prompt_caches_and_does_not_reread(fixture_prompt):
    first = load_prompt("_test_fixture", "sample")
    fixture_prompt.write_text("changed content", encoding="utf-8")
    second = load_prompt("_test_fixture", "sample")
    assert first == second == "original content"
