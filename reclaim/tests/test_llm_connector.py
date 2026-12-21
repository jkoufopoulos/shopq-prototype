"""Tests for the LLM connector selection/caching logic."""

from __future__ import annotations

import pytest

from reclaim.llm import connector as connector_module
from reclaim.llm.connector import clear_connector_cache, get_connector


@pytest.fixture(autouse=True)
def _clear_cache():
    """Every test starts from a clean connector cache."""
    clear_connector_cache()
    yield
    clear_connector_cache()


def test_default_provider_is_gemini(monkeypatch):
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    conn = get_connector()
    assert type(conn).__name__ == "GeminiConnector"


def test_explicit_gemini_provider(monkeypatch):
    monkeypatch.setenv("LLM_PROVIDER", "gemini")
    conn = get_connector()
    assert type(conn).__name__ == "GeminiConnector"


def test_unknown_provider_raises_key_error_naming_valid_options(monkeypatch):
    monkeypatch.setenv("LLM_PROVIDER", "not-a-real-provider")
    with pytest.raises(KeyError, match="gemini"):
        get_connector()


def test_get_connector_is_cached_across_calls(monkeypatch):
    """Repeated calls must return the SAME instance — this is what lets a
    connector's internal model cache (CODE-011's original optimization)
    actually persist across classify()/extract() calls."""
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    first = get_connector()
    second = get_connector()
    assert first is second


def test_clear_connector_cache_forces_a_new_instance(monkeypatch):
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    first = get_connector()
    clear_connector_cache()
    second = get_connector()
    assert first is not second
