"""Tests for LLM call latency telemetry."""

from unittest.mock import MagicMock

import reclaim.llm.retry as retry_module
from reclaim.observability.telemetry import get_latency_stats, reset_latencies


def test_call_llm_records_latency_under_counter_prefix(monkeypatch):
    """call_llm() must record a latency sample under '{counter_prefix}.llm_call'
    so classifier/extractor timing can be measured and compared before/after
    the Task 4 concurrency change."""
    reset_latencies()

    fake_response = MagicMock()
    fake_response.text = '{"ok": true}'
    fake_model = MagicMock()
    fake_model.generate_content.return_value = fake_response

    monkeypatch.setattr(
        retry_module, "get_gemini_model_with_options", lambda **kwargs: fake_model
    )

    retry_module.call_llm("a test prompt", counter_prefix="test_stage")

    stats = get_latency_stats("test_stage.llm_call")
    assert stats["count"] == 1
