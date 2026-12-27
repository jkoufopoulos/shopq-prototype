"""Tests for in-memory LLM budget tracking."""

import threading
from datetime import UTC, datetime, timedelta

import pytest

from reclaim.infrastructure import llm_budget
from reclaim.infrastructure.llm_budget import check_budget, record_llm_call


@pytest.fixture(autouse=True)
def _fresh_counters():
    """Counters are module-level state, so clear them around every test."""
    llm_budget._user_calls.clear()
    llm_budget._global_counter.clear()
    yield
    llm_budget._user_calls.clear()
    llm_budget._global_counter.clear()


@pytest.fixture
def clock(monkeypatch):
    """Controls what time the budget thinks it is."""
    current = {"now": datetime(2026, 1, 1, 23, 59, 30, tzinfo=UTC)}
    monkeypatch.setattr(llm_budget, "_utc_now", lambda: current["now"])
    return current


def test_record_llm_call_is_thread_safe_under_concurrent_calls():
    """N threads each recording M calls for the same user must land on
    exactly N*M in both the per-user and global counters — no lost updates
    from the TTLCache's unsynchronized read-modify-write."""
    user_id = "concurrency-test-user"

    num_threads = 20
    calls_per_thread = 50

    def worker():
        for _ in range(calls_per_thread):
            record_llm_call(user_id, "classifier")

    threads = [threading.Thread(target=worker) for _ in range(num_threads)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    expected = num_threads * calls_per_thread
    status = check_budget(user_id)
    assert status.user_calls_today == expected
    assert status.global_calls_today == expected


def test_user_limit_resets_the_next_day_for_someone_who_never_stops_calling(clock):
    """A user who scans every day must get a new allowance every day.

    The counter used to be a TTLCache entry whose 24h expiry was renewed by
    every call, so for an active user it only ever went up: after 500 calls in
    total they were locked out for good."""
    for _ in range(3):
        record_llm_call("daily-user")
    assert not check_budget("daily-user", user_limit=3).is_allowed

    clock["now"] += timedelta(minutes=1)

    status = check_budget("daily-user", user_limit=3)
    assert status.is_allowed
    assert status.user_calls_today == 0


def test_global_limit_resets_the_next_day(clock):
    for user in ("a", "b", "c"):
        record_llm_call(user)
    assert not check_budget("d", global_limit=3).is_allowed

    clock["now"] += timedelta(minutes=1)

    status = check_budget("d", global_limit=3)
    assert status.is_allowed
    assert status.global_calls_today == 0


def test_seconds_until_reset_is_exactly_when_the_count_starts_again(clock):
    record_llm_call("u")
    assert llm_budget.seconds_until_reset() == 30

    clock["now"] += timedelta(seconds=29)
    assert check_budget("u").user_calls_today == 1
    clock["now"] += timedelta(seconds=1)
    assert check_budget("u").user_calls_today == 0


def test_calls_on_the_same_day_keep_counting(clock):  # noqa: ARG001
    record_llm_call("u")
    record_llm_call("u")
    assert check_budget("u").user_calls_today == 2
