"""Thread-safety tests for in-memory telemetry counters."""

import threading

from reclaim.observability.telemetry import _COUNTERS, counter


def test_counter_is_thread_safe_under_concurrent_increments():
    """N threads each incrementing the same counter M times must land on
    exactly N*M — no lost updates from an unsynchronized read-modify-write
    on a plain dict."""
    name = "test.concurrency.counter"
    _COUNTERS.pop(name, None)

    num_threads = 20
    increments_per_thread = 50

    def worker():
        for _ in range(increments_per_thread):
            counter(name)

    threads = [threading.Thread(target=worker) for _ in range(num_threads)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert _COUNTERS[name] == num_threads * increments_per_thread
