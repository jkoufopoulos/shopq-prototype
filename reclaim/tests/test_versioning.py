"""Tests for content-derived prompt versioning."""

from __future__ import annotations

from reclaim.utils.versioning import compute_prompt_version


def test_compute_prompt_version_is_deterministic():
    v1 = compute_prompt_version("system instruction text", "user template text")
    v2 = compute_prompt_version("system instruction text", "user template text")
    assert v1 == v2


def test_compute_prompt_version_changes_with_content():
    v1 = compute_prompt_version("system instruction text", "user template text")
    v2 = compute_prompt_version("CHANGED system instruction", "user template text")
    assert v1 != v2


def test_compute_prompt_version_is_short_hex():
    version = compute_prompt_version("anything")
    assert len(version) == 8
    assert all(c in "0123456789abcdef" for c in version)


def test_compute_prompt_version_distinguishes_argument_boundaries():
    """ "ab" + "c" must hash differently from "a" + "bc" — a naive
    concatenation (template_a + template_b) would collide here."""
    v1 = compute_prompt_version("ab", "c")
    v2 = compute_prompt_version("a", "bc")
    assert v1 != v2
