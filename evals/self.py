#!/usr/bin/env python3
"""Can Crumb develop Crumb? Runs real issues of this repository.

Each issue gets a fresh clone of HEAD with no remote, one `crumb exec` turn
with full tool access, then the repository's own checks. The patch is kept
for review. Only issues written by a maintainer are used, because their text
drives an agent that can run commands on this machine.

Usage:
    python3 evals/self.py ISSUE [ISSUE ...] [--crumb PATH] [--timeout SECONDS]
                          [--no-checks]

Writes evals/results/self-<timestamp>/ with result.json and one patch per
issue. Spends real model tokens and needs an authenticated `gh`.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from run import (
    REPO,
    ROOT,
    add_model_arguments,
    crumb_version,
    describe_settings,
    forced_model,
    git_commit,
    run_crumb,
    workspace_config,
)

GITHUB_REPO = "elixpo/crumb.elixpo"
MAINTAINERS = {"Circuit-Overtime"}
CHECKS = [
    "cargo fmt --all --check",
    "cargo clippy --workspace --all-targets -- -D warnings",
    "cargo test --workspace --all-targets",
]


def git(folder: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=folder, capture_output=True, text=True, check=True
    ).stdout


def issue_prompt(number: int) -> str:
    issue = json.loads(subprocess.run(
        ["gh", "issue", "view", str(number), "-R", GITHUB_REPO,
         "--json", "title,body,author"],
        capture_output=True, text=True, check=True, timeout=60,
    ).stdout)
    author = issue["author"]["login"]
    if author not in MAINTAINERS:
        raise ValueError(f"#{number} was written by {author}, not a maintainer")
    return (
        f"Resolve issue #{number} of this repository: {issue['title']}\n\n"
        f"{issue['body']}\n\n"
        "Follow AGENTS.md. Add tests. Finish only when the code builds and the "
        "tests pass. Do not commit or push."
    )


def clone(folder: Path, base: str, config: dict) -> None:
    subprocess.run(
        ["git", "clone", "--quiet", "--no-hardlinks", str(REPO), str(folder)], check=True
    )
    git(folder, "checkout", "--quiet", "--detach", base)
    git(folder, "remote", "remove", "origin")
    (folder / ".crumb").mkdir(exist_ok=True)
    (folder / ".crumb/agent.json").write_text(json.dumps(config, indent=2))


def patch_since(folder: Path, base: str) -> str:
    git(folder, "add", "-A")
    git(folder, "reset", "--quiet", "--", ".crumb")
    return git(folder, "diff", "--cached", base)


def failed_checks(folder: Path) -> list[str]:
    # One shared target folder, so only the first clone compiles everything.
    env = {**os.environ, "CARGO_TARGET_DIR": str(REPO / "target/self-eval")}
    for command in CHECKS:
        check = subprocess.run(
            command, cwd=folder, shell=True, capture_output=True, text=True, env=env
        )
        if check.returncode != 0:
            return [f"`{command}` failed: {(check.stdout + check.stderr).strip()[-2000:]}"]
    return []


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("issues", nargs="+", type=int)
    parser.add_argument("--crumb", default=str(REPO / "target/release/crumb"))
    parser.add_argument("--timeout", type=int, default=3900)
    parser.add_argument("--no-checks", action="store_true", help="only collect patches")
    parser.add_argument("--max-steps", type=int, default=150)
    parser.add_argument("--max-tool-calls", type=int, default=400)
    parser.add_argument("--max-seconds", type=int, default=3600)
    add_model_arguments(parser)
    arguments = parser.parse_args()
    try:
        config = workspace_config(arguments)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    config.setdefault("limits", {}).update(
        max_steps=arguments.max_steps,
        max_tool_calls=arguments.max_tool_calls,
        max_wall_time_seconds=arguments.max_seconds,
    )
    crumb = Path(arguments.crumb).resolve()
    if not crumb.is_file():
        print(f"crumb binary not found: {crumb} (build with cargo build --release -p crumb-cli)")
        return 2
    base = git_commit()
    output = ROOT / "results" / f"self-{time.strftime('%Y%m%d-%H%M%S')}"
    output.mkdir(parents=True)
    results = []
    for number in arguments.issues:
        with tempfile.TemporaryDirectory(prefix=f"crumb-self-{number}-") as temporary:
            folder = Path(temporary) / "repo"
            try:
                prompt = issue_prompt(number)
                clone(folder, base, config)
                result, log, elapsed, model = run_crumb(
                    str(crumb), folder, prompt, arguments.timeout,
                    forced_model(arguments, config),
                )
                patch = patch_since(folder, base)
                (output / f"{number}.patch").write_text(patch)
                failures = [] if result else [f"no result: {log}"]
                if result and result.get("finish_reason") not in ("stop", None):
                    failures.append(f"finished with {result.get('finish_reason')}")
                if not patch:
                    failures.append("changed nothing")
                elif not arguments.no_checks:
                    failures += failed_checks(folder)
            except (ValueError, subprocess.SubprocessError) as error:
                result, elapsed, model, failures = None, 0.0, None, [str(error)]
        usage = (result or {}).get("usage", {})
        tokens = usage.get("input_tokens", 0) + usage.get("output_tokens", 0)
        results.append({
            "issue": number,
            "passed": not failures,
            "failures": failures,
            "model": model,
            "tokens": tokens,
            "seconds": round(elapsed, 1),
            "answer": (result or {}).get("response", "")[:4000],
        })
        mark = "PASS" if not failures else "FAIL"
        summary = failures[0].splitlines()[0] if failures else ""
        print(f"{mark}  #{number:<6} {tokens:>9} tok  {elapsed:7.1f}s  {summary}", flush=True)
        (output / "result.json").write_text(json.dumps({
            "crumb_version": crumb_version(str(crumb)),
            "commit": base,
            "settings": describe_settings(config) if forced_model(arguments, config) else "built-in routing",
            "results": results,
        }, indent=2))
    passes = sum(result["passed"] for result in results)
    print(f"\n{passes}/{len(results)} issues passed · patches in {output}")
    return 0 if passes == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
