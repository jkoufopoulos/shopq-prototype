"""Thread-safety tests for in-memory LLM budget tracking."""

import threading

from reclaim.infrastructure.llm_budget import (
    _GLOBAL_KEY,
    _global_counter,
    _user_calls,
    record_llm_call,
)


def test_record_llm_call_is_thread_safe_under_concurrent_calls():
    """N threads each recording M calls for the same user must land on
    exactly N*M in both the per-user and global counters — no lost updates
    from the TTLCache's unsynchronized read-modify-write."""
    user_id = "concurrency-test-user"
    _user_calls.pop(user_id, None)
    _global_counter.pop(_GLOBAL_KEY, None)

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
    assert _user_calls[user_id] == expected
    assert _global_counter[_GLOBAL_KEY] == expected
