"""Tests for LLM call latency telemetry."""

from unittest.mock import MagicMock

import pytest

import reclaim.llm.retry as retry_module
from reclaim.llm.connector import LLMError, LLMRateLimitedError
from reclaim.observability.telemetry import get_latency_stats, reset_latencies


def test_call_llm_records_latency_under_counter_prefix(monkeypatch):
    """call_llm() must record a latency sample under '{counter_prefix}.llm_call'
    so classifier/extractor timing can be measured and compared before/after
    a concurrency change, regardless of which LLM connector is configured."""
    reset_latencies()

    fake_connector = MagicMock()
    fake_connector.generate.return_value = '{"ok": true}'

    monkeypatch.setattr(retry_module, "get_connector", lambda: fake_connector)

    retry_module.call_llm("a test prompt", counter_prefix="test_stage")

    stats = get_latency_stats("test_stage.llm_call")
    assert stats["count"] == 1


def test_call_llm_retries_on_rate_limited_then_succeeds(monkeypatch):
    """A connector that raises LLMRateLimitedError once then succeeds
    should still return the successful result — proving call_llm() retries
    on the normalized exception types, not Gemini-specific ones."""
    fake_connector = MagicMock()
    fake_connector.generate.side_effect = [LLMRateLimitedError("429"), '{"ok": true}']

    monkeypatch.setattr(retry_module, "get_connector", lambda: fake_connector)

    result = retry_module.call_llm("a test prompt", counter_prefix="test_stage")

    assert result == '{"ok": true}'
    assert fake_connector.generate.call_count == 2


def test_call_llm_does_not_retry_on_plain_llm_error(monkeypatch):
    """A plain LLMError (not one of the four retryable subtypes) must not
    be retried — tenacity's retry_if_exception_type should only match the
    four normalized retryable types."""
    fake_connector = MagicMock()
    fake_connector.generate.side_effect = LLMError("not retryable")

    monkeypatch.setattr(retry_module, "get_connector", lambda: fake_connector)

    with pytest.raises(LLMError):
        retry_module.call_llm("a test prompt", counter_prefix="test_stage")

    assert fake_connector.generate.call_count == 1
