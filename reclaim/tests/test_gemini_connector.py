"""Tests for GeminiConnector: exception translation and backend fallback."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

from reclaim.llm.connector import (
    LLMConnectionError,
    LLMError,
    LLMRateLimitedError,
    LLMTimeoutError,
    LLMUnavailableError,
)
from reclaim.llm.gemini_connector import GeminiConnector


def _fake_model(response_text: str = '{"ok": true}'):
    model = MagicMock()
    model.generate_content.return_value = MagicMock(text=response_text)
    return model


def _fake_model_raising(exc: Exception):
    model = MagicMock()
    model.generate_content.side_effect = exc
    return model


class TestExceptionTranslation:
    """Each Vertex AI SDK exception must map to the correct normalized type —
    callers (retry.py) must never see a google.api_core exception directly."""

    def test_deadline_exceeded_becomes_timeout(self, monkeypatch):
        from google.api_core.exceptions import DeadlineExceeded

        connector = GeminiConnector()
        monkeypatch.setattr(
            connector,
            "_get_model",
            lambda _system_instruction: _fake_model_raising(DeadlineExceeded("too slow")),
        )
        with pytest.raises(LLMTimeoutError):
            connector.generate(
                "prompt",
                system_instruction=None,
                response_schema=None,
                temperature=0.1,
                max_output_tokens=1024,
            )

    def test_service_unavailable_becomes_unavailable(self, monkeypatch):
        from google.api_core.exceptions import ServiceUnavailable

        connector = GeminiConnector()
        monkeypatch.setattr(
            connector,
            "_get_model",
            lambda _system_instruction: _fake_model_raising(ServiceUnavailable("down")),
        )
        with pytest.raises(LLMUnavailableError):
            connector.generate(
                "prompt",
                system_instruction=None,
                response_schema=None,
                temperature=0.1,
                max_output_tokens=1024,
            )

    def test_resource_exhausted_becomes_rate_limited(self, monkeypatch):
        from google.api_core.exceptions import ResourceExhausted

        connector = GeminiConnector()
        monkeypatch.setattr(
            connector,
            "_get_model",
            lambda _system_instruction: _fake_model_raising(ResourceExhausted("429")),
        )
        with pytest.raises(LLMRateLimitedError):
            connector.generate(
                "prompt",
                system_instruction=None,
                response_schema=None,
                temperature=0.1,
                max_output_tokens=1024,
            )

    def test_internal_server_error_becomes_connection_error(self, monkeypatch):
        from google.api_core.exceptions import InternalServerError

        connector = GeminiConnector()
        monkeypatch.setattr(
            connector,
            "_get_model",
            lambda _system_instruction: _fake_model_raising(InternalServerError("500")),
        )
        with pytest.raises(LLMConnectionError):
            connector.generate(
                "prompt",
                system_instruction=None,
                response_schema=None,
                temperature=0.1,
                max_output_tokens=1024,
            )

    def test_successful_call_returns_response_text(self, monkeypatch):
        connector = GeminiConnector()
        monkeypatch.setattr(
            connector,
            "_get_model",
            lambda _system_instruction: _fake_model('{"ok": true}'),
        )
        result = connector.generate(
            "prompt",
            system_instruction=None,
            response_schema=None,
            temperature=0.1,
            max_output_tokens=1024,
        )
        assert result == '{"ok": true}'

    def test_unreadable_answer_is_reported_without_quoting_it(self, monkeypatch):
        """The error is logged, and the SDK's own message contains the whole answer."""
        from vertexai.generative_models import GenerationResponse

        in_two_parts = GenerationResponse.from_dict(
            {
                "candidates": [
                    {
                        "content": {
                            "role": "model",
                            "parts": [{"text": '{"merchant_name": "PRIVATE'}, {"text": '"}'}],
                        },
                        "finish_reason": "STOP",
                    }
                ]
            }
        )
        model = MagicMock()
        model.generate_content.return_value = in_two_parts
        connector = GeminiConnector()
        monkeypatch.setattr(connector, "_get_model", lambda _system_instruction: model)

        with pytest.raises(LLMError) as error:
            connector.generate(
                "prompt",
                system_instruction=None,
                response_schema=None,
                temperature=0.1,
                max_output_tokens=1024,
            )

        assert "finish reason: STOP" in str(error.value)
        assert "PRIVATE" not in str(error.value)
        assert error.value.__suppress_context__, "a traceback would print the original message"


class TestBackendFallback:
    """Vertex AI (service-account auth) is tried first; google-generativeai
    (API key) is the local-dev fallback when Vertex credentials aren't
    available. This must be detected eagerly (google.auth.default()), not
    discovered only on the first real generate_content() call."""

    def test_uses_vertex_when_credentials_available(self, monkeypatch):
        import google.auth

        monkeypatch.setattr(google.auth, "default", lambda: (MagicMock(), "project"))
        monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "test-project")

        import vertexai

        monkeypatch.setattr(vertexai, "init", lambda **_kwargs: None)

        fake_vertex_model = MagicMock()
        monkeypatch.setattr(
            "vertexai.generative_models.GenerativeModel",
            lambda *_a, **_k: fake_vertex_model,
        )

        connector = GeminiConnector()
        model = connector._get_model(system_instruction=None)

        assert model is fake_vertex_model
        assert connector._backend == "vertexai"

    def test_falls_back_to_genai_when_vertex_credentials_unavailable(self, monkeypatch):
        import google.auth

        def raise_default_credentials_error():
            raise google.auth.exceptions.DefaultCredentialsError("no ADC")

        monkeypatch.setattr(google.auth, "default", raise_default_credentials_error)
        monkeypatch.setenv("GOOGLE_API_KEY", "fake-key-for-test")

        import google.generativeai as genai

        fake_genai_model = MagicMock()
        monkeypatch.setattr(genai, "configure", lambda **_kwargs: None)
        monkeypatch.setattr(genai, "GenerativeModel", lambda *_a, **_k: fake_genai_model)

        connector = GeminiConnector()
        model = connector._get_model(system_instruction=None)

        assert model is fake_genai_model
        assert connector._backend == "genai"

    def test_raises_llm_error_when_neither_backend_available(self, monkeypatch):
        import google.auth

        def raise_default_credentials_error():
            raise google.auth.exceptions.DefaultCredentialsError("no ADC")

        monkeypatch.setattr(google.auth, "default", raise_default_credentials_error)
        monkeypatch.delenv("GOOGLE_API_KEY", raising=False)

        from reclaim.llm.connector import LLMError

        connector = GeminiConnector()
        with pytest.raises(LLMError):
            connector._get_model(system_instruction=None)


class TestConcurrentModelInit:
    """reclaim.returns.extractor's ThreadPoolExecutor (backend-llm-concurrency)
    calls classify()/extract() — and therefore _get_model() — from multiple
    worker threads at once. The first request for a given system_instruction
    must initialize exactly one model, not one per racing thread."""

    def test_concurrent_calls_for_same_system_instruction_init_once(self, monkeypatch):
        import threading
        import time

        connector = GeminiConnector()
        init_call_count = {"n": 0}

        def slow_init(_system_instruction):
            # Simulate real initialization taking long enough for two
            # threads to race on the check-then-set without the lock.
            time.sleep(0.05)
            init_call_count["n"] += 1
            return _fake_model()

        monkeypatch.setattr(connector, "_init_model", slow_init)

        threads = [
            threading.Thread(target=connector._get_model, args=("shared instruction",))
            for _ in range(8)
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert init_call_count["n"] == 1
