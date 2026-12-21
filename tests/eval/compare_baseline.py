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

    return {
        "overall_pass_rate_delta": round(overall_delta, 1),
        "per_tag_deltas": per_tag_deltas,
        "failure_breakdown_deltas": failure_breakdown_deltas,
        "regressions": sorted(regressions),
        "regressed": len(regressions) > 0,
    }


def print_comparison(comparison: dict) -> None:
    print("\n" + "=" * 60)
    print("  Baseline Comparison")
    print("=" * 60)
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

    if not BASELINE_PATH.exists() and not args.write_baseline:
        print(
            f"ERROR: no baseline at {BASELINE_PATH}. Run once with --write-baseline "
            "against a known-good config before comparing."
        )
        sys.exit(1)

    baseline = json.loads(BASELINE_PATH.read_text()) if BASELINE_PATH.exists() else None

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

    if baseline is None:
        # Bootstrapping the very first baseline — nothing to compare against yet.
        BASELINE_PATH.write_text(json.dumps(candidate, indent=2))
        print(f"No existing baseline — wrote the first one to {BASELINE_PATH}")
        sys.exit(0)

    comparison = compare(baseline, candidate)
    print_comparison(comparison)

    if args.write_baseline:
        BASELINE_PATH.write_text(json.dumps(candidate, indent=2))
        print(f"Wrote new baseline to {BASELINE_PATH}")

    sys.exit(1 if comparison["regressed"] else 0)


if __name__ == "__main__":
    main()
