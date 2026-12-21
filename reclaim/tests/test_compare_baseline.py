"""Unit tests for tests/eval/compare_baseline.py's pure comparison/bootstrap logic.

No live server or real API calls here — everything is built from constructed
report dicts shaped like what run_evals.py's generate_report() produces.
"""

from __future__ import annotations

from tests.eval.compare_baseline import compare, should_bootstrap


def _case(case_id: str, passed: bool, tags: list[str] | None = None) -> dict:
    return {
        "case_id": case_id,
        "tags": tags or ["amazon"],
        "passed": passed,
        "eval_count": 1,
        "failure_count": 0 if passed else 1,
        "failures": [],
        "evals": [],
    }


def _report(cases: list[dict], failure_breakdown: dict | None = None) -> dict:
    return {
        "cases": cases,
        "failure_breakdown": failure_breakdown or {},
    }


def test_compare_no_regressions_when_candidate_matches_baseline():
    baseline = _report([_case("a", True), _case("b", False), _case("c", True)])
    candidate = _report([_case("a", True), _case("b", False), _case("c", True)])

    result = compare(baseline, candidate)

    assert result["regressed"] is False
    assert result["regressions"] == []


def test_compare_detects_seeded_regression():
    baseline = _report([_case("a", True), _case("b", True)])
    candidate = _report([_case("a", True), _case("b", False)])

    result = compare(baseline, candidate)

    assert result["regressed"] is True
    assert result["regressions"] == ["b"]


def test_compare_counts_missing_case_as_regression():
    baseline = _report([_case("a", True), _case("b", True)])
    candidate = _report([_case("a", True)])  # "b" dropped entirely

    result = compare(baseline, candidate)

    assert result["regressed"] is True
    assert "b" in result["regressions"]


def test_compare_scope_mismatch_detected_for_disjoint_case_sets():
    baseline = _report([_case("amz-1", True, ["amazon"]), _case("amz-2", True, ["amazon"])])
    candidate = _report([_case("tgt-1", True, ["target"]), _case("tgt-2", True, ["target"])])

    result = compare(baseline, candidate)

    assert result["scope_mismatch"] is True
    assert result["baseline_case_ids"] == ["amz-1", "amz-2"]
    assert result["candidate_case_ids"] == ["tgt-1", "tgt-2"]


def test_compare_no_scope_mismatch_when_case_ids_match():
    baseline = _report([_case("a", True), _case("b", True)])
    candidate = _report([_case("a", True), _case("b", False)])

    result = compare(baseline, candidate)

    assert result["scope_mismatch"] is False


def test_compare_scope_mismatch_independent_of_regression_result():
    """Scope mismatch must not change the exit-code-driving `regressed` semantics."""
    baseline = _report([_case("a", True)])
    candidate = _report([_case("a", True), _case("b", True)])  # superset, no regressions

    result = compare(baseline, candidate)

    assert result["scope_mismatch"] is True
    assert result["regressed"] is False
    assert result["regressions"] == []


def test_should_bootstrap_true_when_no_baseline_and_write_flag_passed():
    assert should_bootstrap(baseline_exists=False, write_baseline_flag=True) is True


def test_should_bootstrap_raises_when_no_baseline_and_no_write_flag():
    try:
        should_bootstrap(baseline_exists=False, write_baseline_flag=False)
    except RuntimeError:
        pass
    else:
        raise AssertionError("expected RuntimeError when no baseline and no --write-baseline")


def test_should_bootstrap_false_when_baseline_already_exists():
    assert should_bootstrap(baseline_exists=True, write_baseline_flag=False) is False
    assert should_bootstrap(baseline_exists=True, write_baseline_flag=True) is False
