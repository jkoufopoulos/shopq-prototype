#!/usr/bin/env python3
"""
Diff a fresh eval run against a checked-in baseline — the mechanical gate
for "did this model/prompt swap regress quality."

Usage:
    # Compare current config against the checked-in baseline
    python tests/eval/compare_baseline.py

    # Same options as run_evals.py
    python tests/eval/compare_baseline.py --tag amazon --judges

    # After reviewing a passing comparison, accept it as the new baseline
    python tests/eval/compare_baseline.py --write-baseline

Exit code is non-zero if any case that passed on the baseline now fails.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

try:
    from tests.eval.run_evals import (
        DEFAULT_URL,
        evaluate_case,
        generate_report,
        load_cases,
        send_batch,
        send_single,
    )
except ModuleNotFoundError:
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))
    from tests.eval.run_evals import (
        DEFAULT_URL,
        evaluate_case,
        generate_report,
        load_cases,
        send_batch,
        send_single,
    )

BASELINE_PATH = Path(__file__).parent / "baseline.json"


def _cases_by_id(report: dict) -> dict[str, dict]:
    return {c["case_id"]: c for c in report["cases"]}


def compare(baseline: dict, candidate: dict) -> dict:
    """
    Diff a candidate report against the baseline.

    Returns a dict with:
        overall_pass_rate_delta: float (percentage points, candidate - baseline)
        per_tag_deltas: dict[tag, {"baseline": float, "candidate": float, "delta": float}]
        failure_breakdown_deltas: dict[eval_name, int] (candidate count - baseline count)
        regressions: list of case_ids that passed on baseline and fail on candidate
        regressed: bool — True if `regressions` is non-empty
        scope_mismatch: bool — True if the baseline and candidate don't cover the same
            set of case IDs (e.g. different --tag filters), meaning the pass-rate deltas
            above compare different populations and are not meaningful
        baseline_case_ids: sorted list of case IDs present in the baseline
        candidate_case_ids: sorted list of case IDs present in the candidate
    """
    baseline_cases = _cases_by_id(baseline)
    candidate_cases = _cases_by_id(candidate)

    def pass_rate(cases: dict[str, dict]) -> float:
        if not cases:
            return 0.0
        return sum(1 for c in cases.values() if c["passed"]) / len(cases) * 100

    overall_delta = pass_rate(candidate_cases) - pass_rate(baseline_cases)

    # Per-tag pass rates
    def per_tag_rates(cases: dict[str, dict]) -> dict[str, float]:
        by_tag: dict[str, list[bool]] = {}
        for c in cases.values():
            for tag in c.get("tags", []):
                by_tag.setdefault(tag, []).append(c["passed"])
        return {tag: (sum(v) / len(v) * 100 if v else 0.0) for tag, v in by_tag.items()}

    baseline_tag_rates = per_tag_rates(baseline_cases)
    candidate_tag_rates = per_tag_rates(candidate_cases)
    all_tags = sorted(set(baseline_tag_rates) | set(candidate_tag_rates))
    per_tag_deltas = {
        tag: {
            "baseline": baseline_tag_rates.get(tag, 0.0),
            "candidate": candidate_tag_rates.get(tag, 0.0),
            "delta": candidate_tag_rates.get(tag, 0.0) - baseline_tag_rates.get(tag, 0.0),
        }
        for tag in all_tags
    }

    # Per-eval-name failure counts
    all_eval_names = sorted(
        set(baseline.get("failure_breakdown", {})) | set(candidate.get("failure_breakdown", {}))
    )
    failure_breakdown_deltas = {
        name: candidate.get("failure_breakdown", {}).get(name, 0)
        - baseline.get("failure_breakdown", {}).get(name, 0)
        for name in all_eval_names
    }

    # Cases that regressed: passed on baseline, fail (or missing) on candidate
    regressions = []
    for case_id, base_case in baseline_cases.items():
        if not base_case["passed"]:
            continue
        cand_case = candidate_cases.get(case_id)
        if cand_case is None or not cand_case["passed"]:
            regressions.append(case_id)

    baseline_case_ids = sorted(baseline_cases)
    candidate_case_ids = sorted(candidate_cases)

    return {
        "overall_pass_rate_delta": round(overall_delta, 1),
        "per_tag_deltas": per_tag_deltas,
        "failure_breakdown_deltas": failure_breakdown_deltas,
        "regressions": sorted(regressions),
        "regressed": len(regressions) > 0,
        "scope_mismatch": baseline_case_ids != candidate_case_ids,
        "baseline_case_ids": baseline_case_ids,
        "candidate_case_ids": candidate_case_ids,
    }


def print_comparison(
    comparison: dict,
    *,
    baseline_tag: str | None = None,
    candidate_tag: str | None = None,
) -> None:
    print("\n" + "=" * 60)
    print("  Baseline Comparison")
    print("=" * 60)

    if comparison.get("scope_mismatch"):
        n_base = len(comparison.get("baseline_case_ids", []))
        n_cand = len(comparison.get("candidate_case_ids", []))
        print("\n  " + "!" * 56)
        print("  WARNING: baseline and candidate cover DIFFERENT cases")
        print("  " + "!" * 56)
        print(f"    baseline tag:   {baseline_tag!r} ({n_base} case(s))")
        print(f"    candidate tag:  {candidate_tag!r} ({n_cand} case(s))")
        print(
            "    The baseline was generated with a different --tag/case filter "
            "than this run."
        )
        print(
            "    The overall/per-tag pass-rate deltas below compare DIFFERENT "
            "populations and are NOT meaningful."
        )
        print(
            "    (Regression detection below is still correct: it only looks at "
            "case IDs present in both runs.)"
        )
        print("  " + "!" * 56)

    print(f"\n  Overall pass-rate delta: {comparison['overall_pass_rate_delta']:+.1f} pts")

    print("\n  Per-tag pass rate (baseline -> candidate):")
    for tag, rates in comparison["per_tag_deltas"].items():
        print(
            f"    {tag}: {rates['baseline']:.1f}% -> {rates['candidate']:.1f}% ({rates['delta']:+.1f} pts)"
        )

    nonzero_failure_deltas = {
        k: v for k, v in comparison["failure_breakdown_deltas"].items() if v != 0
    }
    if nonzero_failure_deltas:
        print("\n  Failure-count deltas by eval name:")
        for name, delta in nonzero_failure_deltas.items():
            print(f"    {name}: {delta:+d}")

    if comparison["regressed"]:
        print(
            f"\n  REGRESSED — {len(comparison['regressions'])} case(s) that passed on baseline now fail:"
        )
        for case_id in comparison["regressions"]:
            print(f"    - {case_id}")
    else:
        print("\n  No regressions — every case that passed on baseline still passes.")

    print()


def should_bootstrap(baseline_exists: bool, write_baseline_flag: bool) -> bool:
    """
    Decide whether this run should bootstrap a fresh baseline instead of comparing.

    True when there's no baseline on disk yet AND the caller passed --write-baseline
    (nothing to compare against, so just write one). False when a baseline already
    exists (normal compare path). Raises when there's no baseline and the caller
    didn't ask to create one — main() turns that into the hard-error exit.
    """
    if baseline_exists:
        return False
    if write_baseline_flag:
        return True
    raise RuntimeError("no baseline and --write-baseline not passed")


def _with_baseline_meta(report: dict, tag: str | None, cases: list[dict]) -> dict:
    """Attach scope metadata (tag filter + case IDs) to a report before writing it as baseline."""
    report = dict(report)
    report["_baseline_meta"] = {
        "tag": tag,
        "case_ids": sorted(c["id"] for c in cases),
    }
    return report


def main():
    parser = argparse.ArgumentParser(
        description="Compare a fresh eval run against the checked-in baseline"
    )
    parser.add_argument("--url", default=DEFAULT_URL, help="Base URL of the API")
    parser.add_argument("--tag", help="Filter cases by tag")
    parser.add_argument("--judges", action="store_true", help="Include LLM judge evals")
    parser.add_argument("--batch", action="store_true", help="Send all emails as a single batch")
    parser.add_argument("--token", help="Google OAuth token for authenticated endpoints")
    parser.add_argument(
        "--write-baseline",
        action="store_true",
        help="After running, write the candidate report as the new baseline.json (only do this after reviewing a passing comparison)",
    )
    args = parser.parse_args()

    baseline_exists = BASELINE_PATH.exists()
    try:
        will_bootstrap = should_bootstrap(baseline_exists, args.write_baseline)
    except RuntimeError:
        print(
            f"ERROR: no baseline at {BASELINE_PATH}. Run once with --write-baseline "
            "against a known-good config before comparing."
        )
        sys.exit(1)

    baseline = json.loads(BASELINE_PATH.read_text()) if baseline_exists else None

    cases = load_cases(args.tag)
    print(f"Loaded {len(cases)} cases" + (f" (tag: {args.tag})" if args.tag else ""))

    import httpx

    headers = {"Content-Type": "application/json", "Origin": args.url}
    if args.token:
        headers["Authorization"] = f"Bearer {args.token}"
    client = httpx.Client(headers=headers)

    start = time.monotonic()
    if args.batch:
        results_by_id = send_batch(client, args.url, cases)
        case_results = [
            evaluate_case(
                results_by_id.get(
                    c["id"],
                    {
                        "success": False,
                        "rejection_reason": "missing_from_batch",
                        "stage_reached": "none",
                    },
                ),
                c,
                include_judges=args.judges,
            )
            for c in cases
        ]
    else:
        case_results = [
            evaluate_case(send_single(client, args.url, c), c, include_judges=args.judges)
            for c in cases
        ]
    elapsed = time.monotonic() - start
    client.close()

    candidate = generate_report(case_results, args.url, elapsed)

    if will_bootstrap:
        # Bootstrapping the very first baseline — nothing to compare against yet.
        bootstrapped = _with_baseline_meta(candidate, args.tag, cases)
        BASELINE_PATH.write_text(json.dumps(bootstrapped, indent=2))
        print(f"No existing baseline — wrote the first one to {BASELINE_PATH}")
        sys.exit(0)

    comparison = compare(baseline, candidate)
    print_comparison(
        comparison,
        baseline_tag=(baseline.get("_baseline_meta") or {}).get("tag"),
        candidate_tag=args.tag,
    )

    if args.write_baseline:
        updated = _with_baseline_meta(candidate, args.tag, cases)
        BASELINE_PATH.write_text(json.dumps(updated, indent=2))
        print(f"Wrote new baseline to {BASELINE_PATH}")

    sys.exit(1 if comparison["regressed"] else 0)


if __name__ == "__main__":
    main()
