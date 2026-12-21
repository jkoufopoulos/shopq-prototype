"""
LLM connector interface — the seam a model or provider swap goes through.

Business logic (returnability_classifier.py, field_extractor.py) and the
shared retry wrapper (retry.py) talk only to this Protocol, never to a
provider SDK directly, so swapping Gemini versions — or adding a second
provider later — doesn't touch anything except this module and one new
<provider>_connector.py file.
"""

from __future__ import annotations

import os
from functools import lru_cache
from typing import Protocol


class LLMError(Exception):
    """Base for all normalized connector errors."""


class LLMTimeoutError(LLMError):
    """The provider took too long to respond. Retryable."""


class LLMRateLimitedError(LLMError):
    """The provider rejected the request as rate-limited. Retryable."""


class LLMUnavailableError(LLMError):
    """The provider's service is temporarily unavailable. Retryable."""


class LLMConnectionError(LLMError):
    """A connection-level failure talking to the provider. Retryable."""


class LLMConnector(Protocol):
    """A provider-specific way to send a prompt and get text back."""

    def generate(
        self,
        prompt: str,
        *,
        system_instruction: str | None,
        response_schema: dict | None,
        temperature: float,
        max_output_tokens: int,
    ) -> str:
        """Send a prompt, return the raw response text.

        Raises only the normalized exceptions above — never a provider
        SDK exception type.
        """
        ...


def _build_gemini_connector() -> LLMConnector:
    # Deferred import: gemini_connector.py imports LLMError etc. from this
    # module, so importing it at module level here would be circular.
    from reclaim.llm.gemini_connector import GeminiConnector

    return GeminiConnector()


_CONNECTOR_BUILDERS = {
    "gemini": _build_gemini_connector,
}


@lru_cache(maxsize=None)
def get_connector() -> LLMConnector:
    """
    Get the configured LLM connector (singleton per provider).

    Cached so repeated calls (every classify()/extract() call) reuse the
    same connector instance instead of re-initializing a model client each
    time — the same optimization the old get_gemini_model() @lru_cache
    singleton provided (CODE-011).

    Raises:
        KeyError: If LLM_PROVIDER names a provider with no registered
            connector.
    """
    provider = os.getenv("LLM_PROVIDER", "gemini")
    try:
        builder = _CONNECTOR_BUILDERS[provider]
    except KeyError:
        raise KeyError(
            f"Unknown LLM_PROVIDER '{provider}'. Valid options: "
            f"{sorted(_CONNECTOR_BUILDERS)}"
        ) from None
    return builder()


def clear_connector_cache() -> None:
    """Clear the cached connector. Useful for testing or reconfiguration."""
    get_connector.cache_clear()
