#!/usr/bin/env python3
"""Compare two eval result files scenario by scenario.

Usage:
    python3 evals/compare.py BASELINE.json CANDIDATE.json

Prints each file's Crumb version, model, commit and date, then every
scenario's pass rate in both runs and the totals. Result files written before
runs were stamped (a bare list of scenarios) are read as one run each with an
unknown version.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path


def load(path: Path) -> dict:
    data = json.loads(path.read_text())
    if isinstance(data, list):
        data = {"scenarios": data}
    scenarios = {}
    costs = {}
    for entry in data.get("scenarios", []):
        runs = entry.get("runs", 1)
        passes = entry.get("passes", int(bool(entry.get("passed"))))
        scenarios[entry["scenario"]] = (passes, runs)
        costs[entry["scenario"]] = entry.get("attempts", [])
    return {
        "costs": costs,
        "label": path.name,
        "crumb_version": data.get("crumb_version", "unknown"),
        "model": data.get("model", "unknown"),
        "commit": data.get("commit", "unknown"),
        "settings": data.get("settings", "unknown"),
        "date": data.get("date", "unknown"),
        "repeat": data.get("repeat", 1),
        "scenarios": scenarios,
    }


def rate(result: tuple[int, int] | None) -> str:
    if result is None:
        return "-"
    passes, runs = result
    percent = 100 * passes / runs if runs else 0
    return f"{passes}/{runs} {percent:3.0f}%"


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: " + __doc__.strip().splitlines()[3].strip(), file=sys.stderr)
        return 2
    try:
        baseline, candidate = (load(Path(argument)) for argument in sys.argv[1:])
    except (OSError, ValueError, KeyError) as error:
        print(f"could not read result file: {error}", file=sys.stderr)
        return 2
    for name, result in (("baseline", baseline), ("candidate", candidate)):
        print(f"{name:<10} {result['label']}: {result['crumb_version']} · {result['model']} · "
              f"{result['commit'][:12]} · {result['date']} · repeat {result['repeat']}")
        print(f"{'':<10} {result['settings']}")
    print()
    names = sorted(set(baseline["scenarios"]) | set(candidate["scenarios"]))
    width = max([len(name) for name in names] + [8])
    print(f"{'scenario':<{width}}  {'baseline':>12}  {'candidate':>12}  change")
    for name in names:
        before = baseline["scenarios"].get(name)
        after = candidate["scenarios"].get(name)
        change = ""
        if before and after and before[1] and after[1]:
            delta = round(100 * (after[0] / after[1] - before[0] / before[1]))
            change = f"{delta:+d}%" if delta else ""
        print(f"{name:<{width}}  {rate(before):>12}  {rate(after):>12}  {change}")
    totals = []
    for result in (baseline, candidate):
        shared = [result["scenarios"][name] for name in names
                  if name in baseline["scenarios"] and name in candidate["scenarios"]]
        totals.append((sum(passes for passes, _ in shared), sum(runs for _, runs in shared)))
    print(f"{'total':<{width}}  {rate(totals[0]):>12}  {rate(totals[1]):>12}"
          "  (scenarios in both files)")
    shared_names = set(baseline["scenarios"]) & set(candidate["scenarios"])
    for key in ("tokens", "rounds", "seconds"):
        before, after = (average(result, shared_names, key) for result in (baseline, candidate))
        print(f"{key + ' per run':<{width}}  {before:>12}  {after:>12}")
    return 0


def average(result: dict, names: set[str], key: str) -> str:
    values = [attempt[key] for name in names for attempt in result["costs"].get(name, [])
              if attempt.get(key)]
    return f"{sum(values) / len(values):.1f}" if values else "-"


if __name__ == "__main__":
    sys.exit(main())
