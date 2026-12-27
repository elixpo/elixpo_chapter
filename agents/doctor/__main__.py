"""CLI for the Doctor squad.

Healthy and unknown runs make no model call. Reporting is attempted once; a
failure is recorded in state/doctor.json and the run exits 1, but nothing retries it.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
from datetime import datetime, timedelta, timezone

import structlog
import yaml

from agents.doctor.core import diagnose, load_rows, report_incident

log = structlog.get_logger()


async def _safety(router, text: str) -> None:
    from rtk.models import Message

    response = await router.call(
        "safety",
        [
            Message(
                role="system",
                content="Return exactly SAFE if this public incident report contains no secret, abuse or unsafe "
                "instruction. Otherwise return UNSAFE.",
            ),
            Message(role="user", content=text),
        ],
        effort="low",
        max_tokens=20,
    )
    verdict = (response.choices[0].message.content or "").strip().casefold()
    if re.search(r"\bunsafe\b", verdict) or not re.search(r"\bsafe\b", verdict):
        raise ValueError("incident report failed safety review")


async def _run(*, ledger: str | None, repository: str, dry_run: bool, timeout: float) -> int:
    from lib.config import settings
    from lib.state.store import StateStore

    config = yaml.safe_load((settings.config_dir / "doctor.yaml").read_text())
    models = yaml.safe_load((settings.config_dir / "models.yaml").read_text())
    cache_policy = yaml.safe_load((settings.config_dir / "cache.yaml").read_text()) or {}
    cacheable = {ns.removeprefix("model.") for ns in (cache_policy.get("namespaces") or {}) if ns.startswith("model.")}

    rows, unreadable = load_rows(ledger or settings.state_dir / "token_log.jsonl")
    report = diagnose(rows, config=config, models=models, cacheable_roles=cacheable)
    report["unreadable_rows"] = unreadable

    status = 0
    if report["health"] == "anomalous":
        incident = config.get("incident") or {}
        router = api = None
        try:
            from lib.github.api import GitHubAPI
            from rtk import Budget, Router
            from rtk.breaker import CircuitBreaker

            ceiling = int(incident.get("model_token_ceiling", 400))
            router = Router.from_settings(
                "doctor",
                budget=Budget("doctor", limit=ceiling, kill_multiple=1.0),
                breaker=CircuitBreaker(max_calls=1),
                cache=None,
            )
            api = GitHubAPI.from_token(settings.github.token)
            report["reporting"] = await asyncio.wait_for(
                report_incident(
                    api,
                    repository,
                    report,
                    safety=lambda text: _safety(router, text),
                    label=incident.get("label", "doctor-incident"),
                    cooldown=timedelta(hours=float(incident.get("cooldown_hours", 24))),
                    dry_run=dry_run,
                ),
                timeout=timeout,
            )
        except Exception as exc:  # one attempt only; the next scheduled run is the retry
            report["reporting"] = {"status": "failed", "error": str(exc)[:300]}
            status = 1
        finally:
            if api is not None:
                await api.close()
            if router is not None:
                await router.aclose()
    reporting = report.get("reporting") or {}
    report["last_reported"] = {
        "fingerprint": reporting.get("fingerprint", ""),
        "at": reporting.get("reported_at", ""),
    }
    StateStore(settings.state_dir).write_state(
        "doctor.json", report, producer="doctor", status=report["health"], ttl=timedelta(days=2),
        now=datetime.now(timezone.utc),
    )
    print(json.dumps(report, indent=2, sort_keys=True, default=str))
    return status


def main() -> None:
    parser = argparse.ArgumentParser(description="Diagnose token spend and loops from the RTK ledger")
    parser.add_argument("--ledger", help="ledger path (default: state/token_log.jsonl)")
    parser.add_argument("--repo", dest="repository", default=os.environ.get("GITHUB_REPOSITORY", "elixpo/agent.elixpo"))
    parser.add_argument("--dry-run", action="store_true", help="diagnose and preview the incident without posting")
    parser.add_argument("--timeout", type=float, default=120, help="seconds before reporting is abandoned")
    args = parser.parse_args()
    raise SystemExit(asyncio.run(_run(**vars(args))))


if __name__ == "__main__":
    main()
