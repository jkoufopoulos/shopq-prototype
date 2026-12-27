"""
LLM Budget Tracking for Reclaim API (in-memory, stateless).

SCALE-001: Tracks LLM API usage per user and globally to prevent cost overruns.
Uses in-memory counters — reset on instance restart (acceptable for abuse prevention).

Budget limits (each day starts at 00:00 UTC):
- Per user: 500 LLM calls per day
- Global: 10,000 LLM calls per day

Cost estimates (Gemini Flash):
- Classifier: ~$0.0001 per call
- Extractor: ~$0.0002 per call
- Daily per-user max: ~$0.15
- Daily global max: ~$3.00
"""

from __future__ import annotations

import math
import threading
from datetime import UTC, datetime, timedelta
from typing import NamedTuple

from cachetools import TTLCache

from reclaim.config import LLM_GLOBAL_DAILY_LIMIT, LLM_USER_DAILY_LIMIT
from reclaim.observability.logging import get_logger
from reclaim.observability.telemetry import counter

logger = get_logger(__name__)

# Budget limits (from centralized config)
DEFAULT_USER_DAILY_LIMIT = LLM_USER_DAILY_LIMIT
DEFAULT_GLOBAL_DAILY_LIMIT = LLM_GLOBAL_DAILY_LIMIT

# Cost estimates per call type (for monitoring)
COST_ESTIMATES = {
    "classifier": 0.0001,
    "extractor": 0.0002,
}

# In-memory counters. The UTC day is part of the key, so a new day starts from
# zero. The TTL only clears out finished days: it cannot do the daily reset,
# because every write renews it and an active user's count would never expire.
_DAY_SECONDS = 86400
_user_calls: TTLCache[tuple[str, str], int] = TTLCache(maxsize=10000, ttl=_DAY_SECONDS)
_global_counter: TTLCache[str, int] = TTLCache(maxsize=1, ttl=_DAY_SECONDS)

# Guards all reads/writes to the two TTLCaches above. Needed once
# process_email_batch() calls check_budget()/record_llm_call() from
# multiple worker threads concurrently — TTLCache.get()-then-set() is a
# classic read-modify-write race without this.
_lock = threading.Lock()


def _utc_now() -> datetime:
    return datetime.now(UTC)


def _utc_day() -> str:
    """Today's date in UTC, e.g. "2026-01-31"."""
    return _utc_now().date().isoformat()


def seconds_until_reset() -> int:
    """Seconds until both daily limits start again from zero (00:00 UTC)."""
    now = _utc_now()
    midnight = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
    return math.ceil((midnight - now).total_seconds())


class BudgetStatus(NamedTuple):
    """Current budget status for a user."""

    user_calls_today: int
    user_limit: int
    global_calls_today: int
    global_limit: int
    is_allowed: bool
    reason: str | None


def check_budget(
    user_id: str,
    user_limit: int = DEFAULT_USER_DAILY_LIMIT,
    global_limit: int = DEFAULT_GLOBAL_DAILY_LIMIT,
) -> BudgetStatus:
    """
    Check if user is within budget for LLM calls.

    Args:
        user_id: User to check
        user_limit: Max calls per user per day
        global_limit: Max global calls per day

    Returns:
        BudgetStatus with current usage and whether call is allowed
    """
    day = _utc_day()
    with _lock:
        user_calls = _user_calls.get((day, user_id), 0)
        global_calls = _global_counter.get(day, 0)

    if user_calls >= user_limit:
        return BudgetStatus(
            user_calls_today=user_calls,
            user_limit=user_limit,
            global_calls_today=global_calls,
            global_limit=global_limit,
            is_allowed=False,
            reason=f"User daily limit exceeded ({user_calls}/{user_limit})",
        )

    if global_calls >= global_limit:
        return BudgetStatus(
            user_calls_today=user_calls,
            user_limit=user_limit,
            global_calls_today=global_calls,
            global_limit=global_limit,
            is_allowed=False,
            reason=f"Global daily limit exceeded ({global_calls}/{global_limit})",
        )

    return BudgetStatus(
        user_calls_today=user_calls,
        user_limit=user_limit,
        global_calls_today=global_calls,
        global_limit=global_limit,
        is_allowed=True,
        reason=None,
    )


def record_llm_call(
    user_id: str,
    call_type: str = "classifier",
) -> None:
    """
    Record an LLM call for budget tracking.

    Args:
        user_id: User who made the call
        call_type: Type of call (classifier, extractor)
    """
    day = _utc_day()
    with _lock:
        # Increment user counter
        _user_calls[(day, user_id)] = _user_calls.get((day, user_id), 0) + 1

        # Increment global counter
        _global_counter[day] = _global_counter.get(day, 0) + 1

    counter(f"llm.budget.call.{call_type}")
    logger.debug("Recorded LLM call: user=%s, type=%s", user_id, call_type)
