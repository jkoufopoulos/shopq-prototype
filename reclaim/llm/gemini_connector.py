"""
Gemini implementation of LLMConnector.

Tries Vertex AI first (production/Cloud Run — service-account auth via
Application Default Credentials). Falls back to google-generativeai with
GOOGLE_API_KEY (local dev without GCP credentials).

Absorbs what used to be reclaim/llm/gemini.py's module-level singleton
functions as private instance methods — initialization and the Vertex AI ->
google-generativeai exception translation are now encapsulated here instead
of spread across a shared singleton other modules reached into directly.
"""

from __future__ import annotations

import os
import threading
from typing import Any

from reclaim.infrastructure.settings import GEMINI_LOCATION, GEMINI_MODEL, GOOGLE_CLOUD_PROJECT
from reclaim.llm.connector import (
    LLMConnectionError,
    LLMError,
    LLMRateLimitedError,
    LLMTimeoutError,
    LLMUnavailableError,
)
from reclaim.observability.logging import get_logger

logger = get_logger(__name__)


def _finish_reason(response: Any) -> str:
    """Why the model stopped, such as STOP, MAX_TOKENS or SAFETY."""
    if not response.candidates:
        return "no answer"
    reason = response.candidates[0].finish_reason
    return getattr(reason, "name", str(reason))


class GeminiConnector:
    """LLMConnector implementation backed by Vertex AI or google-generativeai.

    get_connector() caches one GeminiConnector instance process-wide, and
    the backend-llm-concurrency work made classify()/extract() — and
    therefore call_llm() — callable from multiple ThreadPoolExecutor
    worker threads at once (bounded by LLM_MAX_WORKERS). _get_model() is
    the only method with mutable shared state, so it's the only one that
    needs a lock.
    """

    def __init__(self) -> None:
        self._backend: str | None = None
        self._model_cache: dict[str | None, object] = {}
        self._model_cache_lock = threading.Lock()

    def _get_model(self, system_instruction: str | None):
        """Return a cached model instance for this system_instruction,
        initializing one if this is the first request for it. System
        instructions are per-model-instance in the Gemini API, so each
        distinct system_instruction gets its own cached model; None (no
        system instruction) is cached under its own key too.

        Thread-safe: multiple worker threads calling this concurrently for
        the same (new) system_instruction would otherwise race on the
        check-then-set below, each paying the cost of _init_model() and
        the last writer silently winning. The lock makes initialization
        happen once; cache hits don't need to hold it, but Python dict
        reads/writes are already atomic under the GIL, and the rare
        redundant init on an uncontended path isn't worth two code paths
        here — correctness over micro-optimization."""
        with self._model_cache_lock:
            if system_instruction not in self._model_cache:
                self._model_cache[system_instruction] = self._init_model(system_instruction)
            return self._model_cache[system_instruction]

    def _init_model(self, system_instruction: str | None):
        # Read env vars fresh (settings.py may have stale values if loaded
        # before dotenv).
        project = os.getenv("GOOGLE_CLOUD_PROJECT") or GOOGLE_CLOUD_PROJECT
        location = os.getenv("GEMINI_LOCATION", "") or GEMINI_LOCATION or "global"

        vertex_error: Exception | None = None
        try:
            import google.auth
            import vertexai
            from vertexai.generative_models import GenerativeModel

            if not project:
                raise LLMError("GOOGLE_CLOUD_PROJECT not set")

            # vertexai.init()/GenerativeModel() construction succeeds even
            # with no usable credentials — the SDK is lazy and only talks
            # to Google on the first generate_content() call. Resolving
            # ADC here catches a missing service account / gcloud login
            # immediately, so local dev without GCP credentials actually
            # falls through to the google-generativeai branch below.
            google.auth.default()

            vertexai.init(project=project, location=location)
            model = GenerativeModel(
                GEMINI_MODEL,
                system_instruction=system_instruction if system_instruction else None,
            )
            self._backend = "vertexai"

            logger.info(
                "Initialized Gemini model (Vertex AI): project=%s, location=%s, model=%s",
                project,
                location,
                GEMINI_MODEL,
            )
            return model

        except ImportError:
            logger.info("Vertex AI SDK not installed, trying google-generativeai fallback")
        except Exception as e:
            vertex_error = e
            logger.info("Vertex AI unavailable (%s), trying google-generativeai fallback", e)

        try:
            import google.generativeai as genai

            api_key = os.getenv("GOOGLE_API_KEY")
            if not api_key:
                raise LLMError(
                    "Neither Vertex AI nor GOOGLE_API_KEY available. "
                    f"Vertex AI error: {vertex_error}. "
                    "Set up `gcloud auth application-default login` or set GOOGLE_API_KEY."
                )

            genai.configure(api_key=api_key)
            genai_model = genai.GenerativeModel(
                GEMINI_MODEL,
                system_instruction=system_instruction if system_instruction else None,
            )
            self._backend = "genai"

            logger.info("Initialized Gemini model (google-generativeai): model=%s", GEMINI_MODEL)
            return genai_model

        except ImportError as e:
            raise LLMError(
                "No Gemini SDK available. Install google-cloud-aiplatform or google-generativeai."
            ) from e
        except LLMError:
            raise
        except Exception as e:
            logger.error("Failed to initialize Gemini model: %s", e)
            raise LLMError(f"Failed to initialize Gemini: {e}") from e

    def generate(
        self,
        prompt: str,
        *,
        system_instruction: str | None,
        response_schema: dict | None,
        temperature: float,
        max_output_tokens: int,
    ) -> str:
        from google.api_core.exceptions import (
            DeadlineExceeded,
            InternalServerError,
            ResourceExhausted,
            ServiceUnavailable,
        )

        model = self._get_model(system_instruction)

        generation_config: dict[str, object] = {
            "temperature": temperature,
            "max_output_tokens": max_output_tokens,
        }
        # Request JSON output when a response schema is provided. We
        # intentionally omit response_schema from generation_config because
        # the Vertex AI SDK requires protobuf Schema objects (not raw
        # dicts), and the enum types vary across SDK versions. The prompt
        # already specifies the JSON format, and callers have their own
        # JSON parsing fallbacks.
        if response_schema is not None:
            generation_config["response_mime_type"] = "application/json"

        try:
            response = model.generate_content(prompt, generation_config=generation_config)
        except DeadlineExceeded as e:
            raise LLMTimeoutError(str(e)) from e
        except ServiceUnavailable as e:
            raise LLMUnavailableError(str(e)) from e
        except ResourceExhausted as e:
            raise LLMRateLimitedError(str(e)) from e
        except InternalServerError as e:
            raise LLMConnectionError(str(e)) from e
        except Exception as e:
            raise LLMError(str(e)) from e

        try:
            return response.text
        except Exception:
            # Not the SDK's message: it quotes the answer, which is text from the email.
            raise LLMError(
                f"Unreadable answer (finish reason: {_finish_reason(response)})"
            ) from None
