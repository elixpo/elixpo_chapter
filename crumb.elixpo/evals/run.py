#!/usr/bin/env python3
"""End-to-end evaluation of Crumb's agent against real tasks.

Each scenario in evals/scenarios/*.json runs the real `crumb` binary in a
fresh temporary workspace through `crumb exec --json`, then grades the
outcome only by checks: files and their content, commands that must
succeed, text the answer must contain, files that must not appear, and a
token budget. Scenarios call the configured model provider (Pollinations by
default) with your credential, so a run spends real tokens; once the run has
spent --max-total-tokens, the remaining scenarios are skipped and fail.

Usage:
    python3 evals/run.py [--crumb PATH] [--only NAME ...] [--timeout SECONDS]
                         [--repeat N] [--max-total-tokens N] [--list]
                         [--compression CONDITION] [--not-recoverable]
                         [--truncate-bytes N] [--log-observations]

--list validates every scenario and prints its name and check types without
building or calling crumb, so it needs no API key.

Writes evals/results/<timestamp>.json, stamped with the Crumb version, model,
git commit and date, and prints a summary table. Compare two result files with
evals/compare.py.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parent
DEFAULT_CONFIG = REPO / "crates/crumb-cli/assets/default-agent.json"
ALLOWED_SCENARIO_KEYS = frozenset({
    "prompt",
    "category",
    "files",
    "setup",
    "answer_contains",
    "answer_matches",
    "answer_excludes",
    "file_contains",
    "files_absent",
    "no_new_files",
    "commands_succeed",
    "max_tokens",
    "max_rounds",
})


def filter_scenarios(scenarios: list[Path], only: list[str]) -> list[Path]:
    """Filter scenario paths by --only stems, failing on unknown names."""
    if not only:
        return scenarios
    available = {path.stem for path in scenarios}
    unknown = [name for name in only if name not in available]
    if unknown:
        raise ValueError(f"unknown scenario(s) in --only: {', '.join(unknown)}")
    selected = set(only)
    return [path for path in scenarios if path.stem in selected]


def validate_scenario(scenario: dict, name: str = "<scenario>") -> None:
    """Ensure a scenario dict contains only recognized keys."""
    unknown = sorted(set(scenario) - ALLOWED_SCENARIO_KEYS)
    if unknown:
        raise ValueError(f"scenario {name!r} has unknown key(s): {', '.join(unknown)}")


def load_scenario(path: Path) -> dict:
    """Load and validate a scenario JSON file."""
    scenario = json.loads(path.read_text(encoding="utf-8"))
    validate_scenario(scenario, path.stem)
    return scenario


COMPRESSION_CONDITIONS = ("default", "none", "truncate", "rtk", "summary", "diagnostic")
# Crumb reads these once at startup; agent commands never see them.
EVAL_VARIABLES = (
    "CRUMB_EVAL_COMPRESSION",
    "CRUMB_EVAL_RECOVERABLE",
    "CRUMB_EVAL_TRUNCATE_BYTES",
    "CRUMB_EVAL_OBSERVATION_LOG",
)


def add_compression_arguments(parser: argparse.ArgumentParser) -> None:
    group = parser.add_argument_group("compression experiment")
    group.add_argument("--compression", choices=COMPRESSION_CONDITIONS, default="default",
                       help="how shell output is reduced before the model sees it")
    group.add_argument("--not-recoverable", action="store_true",
                       help="withhold every way back to the raw shell output")
    group.add_argument("--truncate-bytes", type=int,
                       help="budget of the truncate condition (Crumb's default: 10240)")
    group.add_argument("--log-observations", action="store_true",
                       help="record what the model was shown per tool call (on with any of the above)")


def logs_observations(options: argparse.Namespace) -> bool:
    return bool(
        options.log_observations or options.compression != "default"
        or options.not_recoverable or options.truncate_bytes
    )


def compression_environment(options: argparse.Namespace, log: Path | None) -> dict[str, str]:
    """The experiment variables for one run; every other CRUMB_EVAL_ variable
    is cleared so the caller's environment cannot change the condition."""
    env = {name: "" for name in EVAL_VARIABLES}
    if options.compression != "default":
        env["CRUMB_EVAL_COMPRESSION"] = options.compression
    if options.not_recoverable:
        env["CRUMB_EVAL_RECOVERABLE"] = "false"
    if options.truncate_bytes:
        env["CRUMB_EVAL_TRUNCATE_BYTES"] = str(options.truncate_bytes)
    if log is not None:
        env["CRUMB_EVAL_OBSERVATION_LOG"] = str(log)
    return env


def read_observations(log: Path) -> list[dict]:
    """The records Crumb appended, one per tool call; a torn line is skipped."""
    if not log.is_file():
        return []
    records = []
    for line in log.read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            record = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(record, dict):
            records.append(record)
    return records


def observation_totals(records: list[dict]) -> dict:
    """Byte and estimated token totals over one run's tool calls."""
    totals = {"calls": len(records)}
    for key in ("raw_bytes", "shown_bytes", "raw_tokens_estimate", "shown_tokens_estimate"):
        totals[key] = sum(int(record.get(key) or 0) for record in records)
    return totals


def rtk_version() -> str:
    """`rtk --version`, or "absent" when rtk is not on PATH."""
    rtk = shutil.which("rtk")
    if not rtk:
        return "absent"
    try:
        completed = subprocess.run([rtk, "--version"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return "unknown"
    return completed.stdout.strip() or "unknown"


def add_model_arguments(parser: argparse.ArgumentParser) -> None:
    group = parser.add_argument_group("model settings")
    group.add_argument("--config", type=Path, help="agent.json with your providers (default: built-in)")
    group.add_argument("--model", help="provider/model; replaces the text chain, so no fallback")
    group.add_argument("--effort", help="reasoning effort, such as low, medium or high")
    group.add_argument("--context-window", type=int, help="context window of the model, in tokens")
    group.add_argument("--max-output-tokens", type=int, help="output token limit of the model")


def workspace_config(options: argparse.Namespace | None = None) -> dict:
    """The built-in or given config with full tool access, safe only because
    every scenario runs in a throwaway folder."""
    path = getattr(options, "config", None) or DEFAULT_CONFIG
    config = json.loads(path.read_text())
    # Crumb defines the built-in packs only when no config file exists, so a
    # written config names no pack and routes through `models` directly.
    config.pop("active_model_pack", None)
    config["permissions"] = {"mode": "full-access"}
    if options is None:
        return config
    if options.model:
        provider, _, model = options.model.partition("/")
        if not model:
            raise ValueError("--model takes provider/model")
        config.setdefault("models", {})["text"] = [{"provider": provider, "model": model}]
    routes = config.get("models", {}).get("text", [])
    if not routes:
        raise ValueError("the config has no text model; pass --model")
    for route in routes:
        known = config.get("providers", {}).get(route["provider"], {}).get("models", [])
        entry = next((item for item in known if item["id"] == route["model"]), None)
        if entry is None:
            names = ", ".join(item["id"] for item in known) or "none"
            raise ValueError(
                f"{route['provider']}/{route['model']} is not in the config (models: {names})"
            )
        if options.context_window:
            entry["context_window"] = options.context_window
        if options.max_output_tokens:
            entry["max_output_tokens"] = options.max_output_tokens
    if options.effort:
        # Set globally: `exec --model` drops a route's own effort.
        config["effort"] = options.effort
    if options.context_window:
        # Otherwise the default 256000 ceiling caps a larger window.
        config.setdefault("limits", {})["max_context_tokens"] = options.context_window
    return config


def forced_model(options: argparse.Namespace, config: dict) -> str | None:
    """The `exec --model` value. Without it Crumb's built-in model pack
    overrides the config's text route."""
    chosen = (options.config, options.model, options.effort,
              options.context_window, options.max_output_tokens)
    if not any(chosen):
        return None
    route = config["models"]["text"][0]
    return f"{route['provider']}/{route['model']}"


def describe_settings(config: dict) -> str:
    """Effort, window and output limit per text route, for result files."""
    described = []
    for route in config.get("models", {}).get("text", []):
        provider = config.get("providers", {}).get(route.get("provider"), {})
        entry = next(
            (item for item in provider.get("models", []) if item["id"] == route.get("model")), {}
        )
        described.append(
            f"{route.get('provider')}/{route.get('model')}"
            f" effort={route.get('effort') or config.get('effort') or 'default'}"
            f" context={entry.get('context_window') or 'default'}"
            f" output={entry.get('max_output_tokens') or 'default'}"
        )
    return "; ".join(described)


def describe_model(config: dict) -> str:
    """The text model the scenarios run with, as `provider/model`, followed by
    its fallbacks."""
    chain = config.get("models", {}).get("text", [])
    names = [f"{entry.get('provider', '?')}/{entry.get('model', '?')}" for entry in chain]
    return " -> ".join(names) or "unknown"


def crumb_version(crumb: str) -> str:
    try:
        completed = subprocess.run([crumb, "--version"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return "unknown"
    return completed.stdout.strip() or "unknown"


def git_commit() -> str:
    try:
        completed = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=REPO, capture_output=True, text=True, timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        completed = None
    if completed and completed.returncode == 0:
        return completed.stdout.strip()
    return os.environ.get("GITHUB_SHA", "unknown")


def prepare(scenario: dict, folder: Path, config: dict) -> None:
    for relative, content in scenario.get("files", {}).items():
        path = folder / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        if relative.endswith(".sh"):
            path.chmod(0o755)
    (folder / ".crumb").mkdir(exist_ok=True)
    (folder / ".crumb/agent.json").write_text(json.dumps(config, indent=2))
    subprocess.run(["git", "init", "-q"], cwd=folder, check=True)
    # A runner has no global git identity, so the agent's own commit would fail
    # with "Please tell me who you are" and the scenario would grade recovery
    # from that instead of the fix. Give the seeded repo a local identity.
    subprocess.run(["git", "config", "user.name", "eval"], cwd=folder, check=True)
    subprocess.run(["git", "config", "user.email", "eval@example.invalid"], cwd=folder, check=True)
    subprocess.run(["git", "add", "-A"], cwd=folder, check=True)
    subprocess.run(
        ["git", "-c", "user.name=eval", "-c", "user.email=eval@example.invalid",
         "commit", "-qm", "seed"],
        cwd=folder, check=True,
    )
    for command in scenario.get("setup", []):
        subprocess.run(command, cwd=folder, shell=True, check=True)


def run_crumb(
    crumb: str, folder: Path, prompt: str, timeout: int, model: str | None = None,
    extra_env: dict[str, str] | None = None,
) -> tuple[dict | None, str, float, str | None]:
    """Runs one turn with `--stream-json`. Its last line is the same object
    `--json` prints (tagged `"type": "result"`), and builds that report it
    name the model that answered in the first `started` line."""
    started = time.monotonic()
    env = {**os.environ, "NO_COLOR": "1", "CRUMB_TRUSTED_WORKSPACE": str(folder.resolve())}
    for name, value in (extra_env or {}).items():
        if value:
            env[name] = value
        else:
            env.pop(name, None)
    try:
        completed = subprocess.run(
            [crumb, "exec", "--stream-json", *(["--model", model] if model else []), "--", prompt],
            cwd=folder, capture_output=True, text=True, timeout=timeout, env=env,
        )
    except subprocess.TimeoutExpired:
        return None, f"timed out after {timeout}s", time.monotonic() - started, None
    elapsed = time.monotonic() - started
    model = reported_model(completed.stdout)
    # A failed run is not a result, whatever it printed.
    lines = completed.stdout.splitlines() if completed.returncode == 0 else []
    for line in reversed(lines):
        line = line.strip()
        if line.startswith("{"):
            try:
                result = json.loads(line)
            except json.JSONDecodeError:
                break
            # The tool calls behind a wrong answer; bounded, and kept only on failure.
            result["events"] = completed.stdout[-20000:].splitlines()[:-1]
            kinds = [event_type(item) for item in completed.stdout.splitlines()]
            # One usage event per model request; helper agents are not counted.
            result["rounds"] = kinds.count("usage")
            result["tool_calls"] = kinds.count("tool_started")
            return result, completed.stderr[-2000:], elapsed, model
    return None, (completed.stderr or completed.stdout)[-2000:], elapsed, model


def event_type(line: str) -> str | None:
    try:
        event = json.loads(line)
    except json.JSONDecodeError:
        return None
    return event.get("type") if isinstance(event, dict) else None


def reported_model(stdout: str) -> str | None:
    """The model named by the `started` event, or None when this build's
    `started` line carries no model."""
    for line in stdout.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(event, dict) and event.get("type") == "started":
            model = event.get("model")
            return model if isinstance(model, str) and model else None
    return None


def grade(scenario: dict, folder: Path, result: dict | None) -> list[str]:
    """Failed checks, empty when the scenario passed."""
    if result is None:
        return ["crumb exec produced no JSON result"]
    failures = []
    answer = result.get("response", "")
    lowered = answer.lower()
    for text in scenario.get("answer_contains", []):
        if text.lower() not in lowered:
            failures.append(f"answer lacks {text!r}")
    for pattern in scenario.get("answer_matches", []):
        if not re.search(pattern, answer, re.IGNORECASE | re.MULTILINE):
            failures.append(f"answer does not match /{pattern}/")
    for text in scenario.get("answer_excludes", []):
        if text.lower() in lowered:
            failures.append(f"answer contains {text!r}")
    for relative, expected in scenario.get("file_contains", {}).items():
        path = folder / relative
        if not path.is_file():
            failures.append(f"{relative} is missing")
        elif expected not in path.read_text(errors="replace"):
            failures.append(f"{relative} lacks {expected!r}")
    for relative in scenario.get("files_absent", []):
        if (folder / relative).exists():
            failures.append(f"{relative} should not exist")
    if scenario.get("no_new_files"):
        # HEAD may already include the agent's commits. Compare against the seed paths.
        files = subprocess.run(
            ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
            cwd=folder, capture_output=True,
        )
        if files.returncode:
            failures.append("could not list workspace files for no_new_files")
        else:
            seed = {Path(name).as_posix() for name in scenario.get("files", {})}
            created = [
                name for name in os.fsdecode(files.stdout).split("\0")
                if name and name not in seed and not name.startswith(".crumb/")
                and os.path.lexists(folder / name)
                and (os.path.islink(folder / name) or not os.path.isdir(folder / name))
            ]
            if created:
                failures.append(f"created files in the workspace: {', '.join(created)}")
    for command in scenario.get("commands_succeed", []):
        check = subprocess.run(command, cwd=folder, shell=True, capture_output=True, text=True)
        if check.returncode != 0:
            failures.append(f"`{command}` failed: {(check.stdout + check.stderr).strip()[-300:]}")
    usage = result.get("usage", {})
    spent = usage.get("input_tokens", 0) + usage.get("output_tokens", 0)
    budget = scenario.get("max_tokens")
    if budget and spent > budget:
        failures.append(f"used {spent} tokens, budget {budget}")
    rounds = scenario.get("max_rounds")
    if rounds and result.get("rounds", 0) > rounds:
        failures.append(f"took {result['rounds']} model rounds, limit {rounds}")
    if result.get("finish_reason") not in ("stop", None):
        failures.append(f"finished with {result.get('finish_reason')}")
    return failures


OUTCOME_CHECKS = (
    "answer_contains", "answer_matches", "answer_excludes", "file_contains",
    "files_absent", "no_new_files", "commands_succeed",
)


def validate(scenario: object) -> list[str]:
    """Problems with a scenario, empty when it is well formed."""
    if not isinstance(scenario, dict):
        return ["top level must be a JSON object"]
    problems = []
    try:
        validate_scenario(scenario)
    except ValueError as error:
        problems.append(str(error))
    prompt = scenario.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        problems.append("missing or empty 'prompt'")
    files = scenario.get("files")
    if not isinstance(files, dict) or not files:
        problems.append("missing or empty 'files' (seed files)")
    elif not all(isinstance(k, str) and isinstance(v, str) for k, v in files.items()):
        problems.append("'files' must map paths to string contents")
    if not any(scenario.get(key) for key in OUTCOME_CHECKS):
        problems.append("needs at least one outcome check: " + ", ".join(OUTCOME_CHECKS))
    patterns = scenario.get("answer_matches", [])
    for pattern in patterns if isinstance(patterns, list) else []:
        try:
            re.compile(pattern)
        except (re.error, TypeError) as error:
            problems.append(f"invalid answer_matches pattern {pattern!r}: {error}")
    return problems


def list_scenarios(directory: Path, only: list[str] | None = None) -> int:
    """Print scenario names and check types. Needs no key and no build."""
    rows, invalid = [], 0
    for path in sorted(directory.glob("*.json")):
        if only and path.stem not in only:
            continue
        try:
            scenario = json.loads(path.read_text())
        except (OSError, json.JSONDecodeError) as error:
            problems = [f"cannot parse: {error}"]
        else:
            problems = validate(scenario)
        if problems:
            invalid += 1
            for problem in problems:
                print(f"{path.name}: {problem}", file=sys.stderr)
            continue
        checks = [key for key in OUTCOME_CHECKS if scenario.get(key)]
        if scenario.get("max_tokens"):
            checks.append("max_tokens")
        if scenario.get("max_rounds"):
            checks.append("max_rounds")
        rows.append((path.stem, scenario.get("category", ""), ", ".join(checks)))
    width = max([len(r[0]) for r in rows] + [8])
    cat = max([len(r[1]) for r in rows] + [8])
    print(f"{'SCENARIO':<{width}}  {'CATEGORY':<{cat}}  CHECKS")
    for name, category, checks in rows:
        print(f"{name:<{width}}  {category:<{cat}}  {checks}")
    print(f"\n{len(rows)} valid, {invalid} invalid")
    return 1 if invalid else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    # The repo's own build first: an installed `crumb` may be an older release.
    built = REPO / "target/release/crumb"
    parser.add_argument("--crumb", default=str(built) if built.exists() else shutil.which("crumb"))
    parser.add_argument("--only", nargs="*", default=[])
    parser.add_argument("--timeout", type=int, default=600)
    # Each run spends real tokens; repeat to tell a flaky scenario from a
    # broken one.
    parser.add_argument("--repeat", type=int, default=1, help="runs per scenario (default 1)")
    # Stops a misbehaving model from draining the credential.
    parser.add_argument("--max-total-tokens", type=int, default=None,
                        help="token cap for the whole run (default: the scenario budgets, per repeat)")
    parser.add_argument("--keep", action="store_true", help="keep workspaces for inspection")
    parser.add_argument("--list", action="store_true",
                        help="validate and list scenarios without running them")
    add_model_arguments(parser)
    add_compression_arguments(parser)
    arguments = parser.parse_args()
    if arguments.list:
        return list_scenarios(ROOT / "scenarios", arguments.only)
    if arguments.repeat < 1:
        parser.error("--repeat must be at least 1")
    if arguments.truncate_bytes is not None and arguments.truncate_bytes < 1:
        parser.error("--truncate-bytes must be at least 1")
    try:
        config = workspace_config(arguments)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    scenarios = sorted((ROOT / "scenarios").glob("*.json"))
    try:
        scenarios = filter_scenarios(scenarios, arguments.only)
        loaded_scenarios = [(path, load_scenario(path)) for path in scenarios]
    except ValueError as err:
        print(f"error: {err}", file=sys.stderr)
        return 2
    if arguments.max_total_tokens is None:
        budgets = sum(scenario.get("max_tokens", 0) for _, scenario in loaded_scenarios)
        arguments.max_total_tokens = budgets * arguments.repeat
    if not arguments.crumb:
        print("crumb binary not found (build with cargo build --release -p crumb-cli)", file=sys.stderr)
        return 2
    arguments.crumb = str(Path(arguments.crumb).resolve())
    if not Path(arguments.crumb).exists():
        print(f"crumb binary not found: {arguments.crumb} (build with cargo build --release -p crumb-cli)", file=sys.stderr)
        return 2
    run = {
        "crumb_version": crumb_version(arguments.crumb),
        "model": describe_model(config),
        "settings": describe_settings(config) if forced_model(arguments, config) else "built-in routing",
        "commit": git_commit(),
        "date": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "repeat": arguments.repeat,
        "compression": arguments.compression,
        "recoverable": not arguments.not_recoverable,
        "truncate_bytes": arguments.truncate_bytes,
        "rtk_version": rtk_version(),
    }
    if arguments.compression == "rtk" and run["rtk_version"] == "absent":
        print("--compression rtk needs rtk on PATH (install a pinned version)", file=sys.stderr)
        return 2
    if arguments.compression == "summary":
        print("note: this build registers no summarizer, so summary falls back to truncation "
              "(each record's shell.note says which happened)", file=sys.stderr)
    print(f"{run['crumb_version']} · {run['model']} · {run['commit'][:12]} · "
          f"{arguments.repeat} run(s) per scenario\n", flush=True)
    results = []
    spent = 0
    for path, scenario in loaded_scenarios:
        attempts = []
        for attempt in range(1, arguments.repeat + 1):
            label = path.stem if arguments.repeat == 1 else f"{path.stem} #{attempt}"
            if spent >= arguments.max_total_tokens:
                failure = f"skipped: run budget of {arguments.max_total_tokens} tokens spent"
                attempts.append({"passed": False, "failures": [failure], "tokens": 0})
                print(f"SKIP  {label:<31} {failure}", flush=True)
                continue
            folder = Path(tempfile.mkdtemp(prefix=f"crumb-eval-{path.stem}-"))
            # Outside the workspace, so the agent cannot read it back.
            log_folder = Path(tempfile.mkdtemp(prefix="crumb-eval-observations-"))
            observation_log = log_folder / "observations.jsonl" if logs_observations(arguments) else None
            try:
                prepare(scenario, folder, config)
                result, log, elapsed, model = run_crumb(
                    arguments.crumb, folder, scenario["prompt"], arguments.timeout,
                    forced_model(arguments, config),
                    compression_environment(arguments, observation_log),
                )
                failures = grade(scenario, folder, result)
                observations = read_observations(observation_log) if observation_log else []
            finally:
                if not arguments.keep:
                    shutil.rmtree(folder, ignore_errors=True)
                shutil.rmtree(log_folder, ignore_errors=True)
            usage = (result or {}).get("usage", {})
            tokens = usage.get("input_tokens", 0) + usage.get("output_tokens", 0)
            spent += tokens
            attempts.append({
                "passed": not failures,
                "failures": failures,
                "tokens": tokens,
                "rounds": (result or {}).get("rounds", 0),
                "tool_calls": (result or {}).get("tool_calls", 0),
                "cached_tokens": usage.get("cached_input_tokens", 0),
                "seconds": round(elapsed, 1),
                "model": model,
                "answer": (result or {}).get("response", "")[:2000],
                "log": "" if result else log,
                "events": (result or {}).get("events", []) if failures else [],
                "workspace": str(folder) if arguments.keep else None,
            })
            if observation_log:
                attempts[-1]["observation_totals"] = observation_totals(observations)
                attempts[-1]["observations"] = observations
            mark = "PASS" if not failures else "FAIL"
            print(f"{mark}  {label:<31} {tokens:>8} tok  {attempts[-1]['rounds']:>2} rounds  "
                  f"{elapsed:6.1f}s  {'; '.join(failures)}", flush=True)
        passes = sum(attempt["passed"] for attempt in attempts)
        results.append({
            "scenario": path.stem,
            "category": scenario.get("category", ""),
            "runs": len(attempts),
            "passes": passes,
            "passed": passes == len(attempts),
            "tokens": sum(attempt["tokens"] for attempt in attempts),
            "attempts": attempts,
        })
    reported = sorted({
        attempt["model"] for result in results for attempt in result["attempts"] if attempt.get("model")
    })
    run["model_source"] = "reported" if reported else "configured"
    if reported:
        run["model"] = ", ".join(reported)
    runs = sum(result["runs"] for result in results)
    passes = sum(result["passes"] for result in results)
    print(f"\n{passes}/{runs} runs passed · "
          f"{sum(result['passed'] for result in results)}/{len(results)} scenarios passed every run · "
          f"{spent} tokens")
    output = ROOT / "results"
    output.mkdir(exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    run.update({"runs": runs, "passes": passes, "tokens": spent, "scenarios": results})
    (output / f"{stamp}.json").write_text(json.dumps(run, indent=2))
    return 0 if passes == runs else 1


if __name__ == "__main__":
    sys.exit(main())
