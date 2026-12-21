"""Shared LLM call with retry logic.

Provides a single retry-decorated function for calling the configured LLM
connector. Both ReturnabilityClassifier (Stage 2) and ReturnFieldExtractor
(Stage 3) use this function. Each stage wraps it in its own try/except to
implement its specific final-failure policy (reject vs fallback).

CODE-003: Retries up to LLM_MAX_RETRIES times with exponential backoff.
Provider-agnostic: retries on the normalized LLM*Error types from
reclaim.llm.connector, not any provider SDK's exception types — the
connector (e.g. GeminiConnector) is responsible for translating its own
SDK's errors into these before they ever reach this module.
"""

from __future__ import annotations

from tenacity import retry, retry_if_exception_type, stop_after_attempt, wait_exponential

from reclaim.config import LLM_MAX_RETRIES, LLM_TIMEOUT_SECONDS
from reclaim.infrastructure.settings import GEMINI_MAX_TOKENS, GEMINI_TEMPERATURE
from reclaim.llm.connector import (
    LLMConnectionError,
    LLMRateLimitedError,
    LLMTimeoutError,
    LLMUnavailableError,
    get_connector,
)
from reclaim.observability.logging import get_logger
from reclaim.observability.telemetry import counter, time_block

logger = get_logger(__name__)


@retry(
    stop=stop_after_attempt(LLM_MAX_RETRIES),
    wait=wait_exponential(multiplier=1, min=1, max=10),
    retry=retry_if_exception_type(
        (LLMTimeoutError, LLMConnectionError, LLMRateLimitedError, LLMUnavailableError)
    ),
    reraise=True,
)
def call_llm(
    prompt: str,
    counter_prefix: str = "llm",
    system_instruction: str | None = None,
    response_schema: dict | None = None,
) -> str:
    """Call the configured LLM connector with retry.

    Args:
        prompt: The prompt to send to the model.
        counter_prefix: Telemetry counter prefix (e.g., "classifier", "extractor").
        system_instruction: Optional system instruction (cached per-connector).
        response_schema: Optional JSON schema for structured output.

    Returns:
        The model's response text.

    Raises:
        LLMTimeoutError, LLMConnectionError, LLMRateLimitedError,
            LLMUnavailableError: Retryable connector errors (retried up to
            LLM_MAX_RETRIES times, then re-raised).
        LLMError: Other connector errors (not retried, caller handles).
    """
    connector = get_connector()
    try:
        with time_block(f"{counter_prefix}.llm_call"):
            return connector.generate(
                prompt,
                system_instruction=system_instruction,
                response_schema=response_schema,
                temperature=GEMINI_TEMPERATURE,
                max_output_tokens=GEMINI_MAX_TOKENS,
            )
    except LLMTimeoutError as e:
        counter(f"returns.{counter_prefix}.timeout")
        logger.warning("LLM call timed out after %ds", LLM_TIMEOUT_SECONDS)
        raise
    except LLMUnavailableError as e:
        counter(f"returns.{counter_prefix}.service_unavailable")
        logger.warning("LLM service unavailable, will retry: %s", e)
        raise
    except LLMRateLimitedError as e:
        counter(f"returns.{counter_prefix}.rate_limited")
        logger.warning("LLM rate limited, will retry: %s", e)
        raise
    except LLMConnectionError as e:
        counter(f"returns.{counter_prefix}.internal_error")
        logger.warning("LLM connection error, will retry: %s", e)
        raise
    except Exception as e:
        logger.error("LLM call failed: %s", e)
        raise
