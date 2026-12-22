"""Deterministic token and loop diagnosis over the RTK ledger, plus one deduplicated incident.

Diagnosis never calls a model. The only model call in the squad is the
safety check on an incident body, made only when one is about to be
posted. The Doctor reads ledger rows and GitHub issues. It never changes
another squad's state, re-runs a squad or raises a budget.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections import Counter, defaultdict
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

MARKER = "<!-- elixpoo:doctor-incident -->"
DISCLOSURE = "_Posted by elixpoo, Elixpo's automated project-management agent._"
_REPORTED = re.compile(r"<!-- elixpoo:doctor fingerprint=([0-9a-f]+) at=([0-9T:.+\-Z]+) -->")
EVIDENCE_ROWS = 5

ACTIONS = {
    "call_spike": "Check the prompt and evidence size sent by this role; lower max_tokens or trim evidence.",
    "role_spike": "Check why this role ran so often or so large; review its trigger and budget.",
    "task_spike": "Check the squad's trigger frequency and per-run budget in config/budgets.yaml.",
    "run_spike": "Inspect the linked run for an oversized prompt or a loop.",
    "retry_loop": "The same request was repeated inside one run; find the retry path and stop it.",
    "retry_storm": "One run made too many model calls; inspect it for a retry storm or escalation loop.",
    "repeated_request": "The same request keeps coming back across runs; the squad may not be making progress.",
    "invalid_outputs": "Responses failed validation; check the role's model, schema and max_tokens.",
    "low_cache_hit_rate": "Check the shared-cache Gist variable and config/cache.yaml TTLs.",
    "routing_violation": "A call used a model that config/models.yaml does not assign to its role.",
}


def _time(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def load_rows(path: str | Path) -> tuple[list[dict], int]:
    """Read ledger rows. Returns (rows, unreadable line count); a missing file is no rows."""
    path = Path(path)
    if not path.exists():
        return [], 0
    rows, bad = [], 0
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            bad += 1
            continue
        if isinstance(row, dict):
            rows.append(row)
        else:
            bad += 1
    return rows, bad


def _evidence(row: dict) -> dict:
    keys = ("timestamp", "task_id", "role", "model", "run_id", "fingerprint", "total_tokens")
    return {key: row[key] for key in keys if key in row}


def _tokens(row: dict) -> int:
    try:
        return int(row.get("total_tokens") or 0)
    except (TypeError, ValueError):
        return 0


def diagnose(
    rows: list[dict],
    *,
    config: dict,
    models: dict | None = None,
    cacheable_roles: set[str] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    current = now or datetime.now(timezone.utc)
    window = timedelta(hours=float(config.get("window_hours", 24)))
    stale_after = timedelta(hours=float(config.get("stale_after_hours", 48)))
    limits = config.get("detectors") or {}

    timed = []
    for row in rows:
        try:
            timed.append((_time(str(row["timestamp"])), row))
        except (KeyError, ValueError):
            continue  # rows without a usable timestamp cannot be placed in the window
    newest = max((at for at, _ in timed), default=None)
    recent = [row for at, row in timed if current - window <= at <= current]
    report: dict[str, Any] = {
        "schema_version": 1,
        "observed_at": current.isoformat(),
        "window": {"from": (current - window).isoformat(), "to": current.isoformat()},
        "newest_row_at": newest.isoformat() if newest else "",
        "anomalies": [],
    }
    if newest is None or current - newest > stale_after:
        report.update(
            health="unknown",
            reason="no recent ledger telemetry" if newest is None else "ledger telemetry is stale",
            totals={"calls": 0, "tokens": 0},
            cache={},
            recommended_action="Check that squads are writing the RTK ledger; missing telemetry is not health.",
            fingerprint="",
        )
        return report

    spent = [row for row in recent if row.get("cache") != "hit"]
    anomalies: list[dict] = []

    def flag(kind: str, subject: str, observed: float, threshold: float, evidence: list[dict]) -> None:
        anomalies.append(
            {
                "kind": kind,
                "subject": subject,
                "observed": observed,
                "threshold": threshold,
                "evidence": [_evidence(row) for row in evidence[:EVIDENCE_ROWS]],
            }
        )

    def largest(group: list[dict]) -> list[dict]:
        return sorted(group, key=_tokens, reverse=True)

    if limits.get("call_tokens"):
        for row in largest(spent):
            if _tokens(row) > limits["call_tokens"]:
                flag("call_spike", f"{row.get('role')} call", _tokens(row), limits["call_tokens"], [row])

    def grouped(field: str) -> dict[str, list[dict]]:
        groups: dict[str, list[dict]] = defaultdict(list)
        for row in spent:
            if row.get(field):
                groups[str(row[field])].append(row)
        return groups

    for kind, field, limit_key in (
        ("role_spike", "role", "role_tokens"),
        ("task_spike", "task_id", "task_tokens"),
        ("run_spike", "run_id", "run_tokens"),
    ):
        if not limits.get(limit_key):
            continue
        for subject, group in sorted(grouped(field).items()):
            total = sum(_tokens(row) for row in group)
            if total > limits[limit_key]:
                flag(kind, subject, total, limits[limit_key], largest(group))

    if limits.get("run_calls"):
        for run_id, group in sorted(grouped("run_id").items()):
            if len(group) > limits["run_calls"]:
                flag("retry_storm", run_id, len(group), limits["run_calls"], largest(group))

    if limits.get("retry_loop"):
        per_run = Counter((row.get("run_id"), row.get("fingerprint")) for row in spent if row.get("run_id"))
        for (run_id, fingerprint), count in sorted(per_run.items(), key=lambda item: str(item[0])):
            if fingerprint and count >= limits["retry_loop"]:
                group = [r for r in spent if r.get("run_id") == run_id and r.get("fingerprint") == fingerprint]
                flag("retry_loop", f"{run_id}/{fingerprint}", count, limits["retry_loop"], group)

    if limits.get("repeated_requests"):
        for fingerprint, group in sorted(grouped("fingerprint").items()):
            if len(group) >= limits["repeated_requests"]:
                flag("repeated_request", fingerprint, len(group), limits["repeated_requests"], group)

    invalid = [row for row in spent if row.get("invalid_output")]
    if limits.get("invalid_outputs") and len(invalid) >= limits["invalid_outputs"]:
        flag("invalid_outputs", "structured output", len(invalid), limits["invalid_outputs"], invalid)

    roles = (models or {}).get("roles") or {}
    if roles:
        wrong = [
            row for row in spent
            if row.get("role") in roles and row.get("model") != roles[row["role"]].get("model")
            and row.get("source") is None  # external harness rows report their own model
        ]
        for role in sorted({row["role"] for row in wrong}):
            group = [row for row in wrong if row["role"] == role]
            flag("routing_violation", role, len(group), 0, group)

    cacheable = [row for row in recent if row.get("role") in (cacheable_roles or set())]
    hits = [row for row in cacheable if row.get("cache") == "hit"]
    rate = len(hits) / len(cacheable) if cacheable else None
    if (
        rate is not None
        and limits.get("min_cache_hit_rate")
        and len(cacheable) >= limits.get("min_cacheable_calls", 1)
        and rate < limits["min_cache_hit_rate"]
    ):
        flag("low_cache_hit_rate", "shared cache", round(rate, 4), limits["min_cache_hit_rate"], [])

    by_role: Counter[str] = Counter()
    for row in spent:
        by_role[str(row.get("role") or "?")] += _tokens(row)
    report.update(
        health="anomalous" if anomalies else "healthy",
        totals={
            "calls": len(spent),
            "tokens": sum(_tokens(row) for row in spent),
            "by_role": dict(sorted(by_role.items())),
        },
        cache={
            "cacheable_calls": len(cacheable),
            "hits": len(hits),
            "hit_rate": round(rate, 4) if rate is not None else None,
            "saved_tokens": sum(int(row.get("saved_tokens") or 0) for row in hits),
        },
        anomalies=anomalies,
        recommended_action=" ".join(dict.fromkeys(ACTIONS[a["kind"]] for a in anomalies)),
        # Stable across runs for the same problem, so reports deduplicate.
        fingerprint=hashlib.sha256(
            json.dumps(sorted((a["kind"], a["subject"]) for a in anomalies)).encode()
        ).hexdigest()[:16]
        if anomalies
        else "",
    )
    return report


def render_incident(report: dict, *, repository: str = "") -> str:
    lines = [
        "## Doctor: token or loop anomaly",
        "",
        f"Window: {report['window']['from']} to {report['window']['to']}. "
        f"{report['totals']['calls']} model calls, {report['totals']['tokens']} tokens.",
        "",
        "| Anomaly | Subject | Observed | Threshold |",
        "| --- | --- | --- | --- |",
    ]
    for anomaly in report["anomalies"]:
        lines.append(
            f"| `{anomaly['kind']}` | `{anomaly['subject']}` | {anomaly['observed']} | {anomaly['threshold']} |"
        )
    lines += ["", "### Evidence", ""]
    for anomaly in report["anomalies"]:
        for row in anomaly["evidence"]:
            run = row.get("run_id", "")
            link = f" ([run {run}](https://github.com/{repository}/actions/runs/{run}))" if run and repository else ""
            lines.append(
                f"- `{anomaly['kind']}`: role `{row.get('role', '?')}`, squad `{row.get('task_id', '?')}`, "
                f"model `{row.get('model', '?')}`, {row.get('total_tokens', 0)} tokens at "
                f"{row.get('timestamp', '?')}{link}"
            )
    lines += ["", f"**Recommended action:** {report['recommended_action']}", "", DISCLOSURE]
    return "\n".join(lines)


def last_reported(texts: list[str]) -> tuple[str, datetime | None]:
    found = [match for text in texts for match in _REPORTED.finditer(text or "")]
    if not found:
        return "", None
    fingerprint, at = found[-1].groups()
    return fingerprint, _time(at)


async def report_incident(
    api,
    repository: str,
    report: dict,
    *,
    safety: Callable[[str], Awaitable[None]],
    label: str,
    cooldown: timedelta,
    now: datetime | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Open or update the single incident issue for an anomalous report. One attempt, never retried."""
    current = now or datetime.now(timezone.utc)
    if report.get("health") != "anomalous":
        return {"status": "not_needed"}
    owner, repo = repository.split("/", 1)
    issues = await api._request(
        "GET", f"/repos/{owner}/{repo}/issues", params={"labels": label, "state": "open", "per_page": 20}
    )
    incident = next((issue for issue in issues or [] if MARKER in (issue.get("body") or "")), None)
    history = []
    if incident is not None:
        history = [incident.get("body") or ""] + [
            comment.get("body") or "" for comment in await api.get_issue_comments(owner, repo, incident["number"])
        ]
    previous, previous_at = last_reported(history)
    if previous == report["fingerprint"] and previous_at and current - previous_at < cooldown:
        return {"status": "cooldown", "issue": incident["number"] if incident else None,
                "fingerprint": previous, "reported_at": previous_at.isoformat()}

    body = render_incident(report, repository=repository)
    await safety(body)  # raises when the safety model does not return SAFE; nothing is posted
    stamp = f"<!-- elixpoo:doctor fingerprint={report['fingerprint']} at={current.isoformat()} -->"
    if dry_run:
        return {"status": "preview", "issue": incident["number"] if incident else None, "body": body}
    if incident is None:
        await api.ensure_label(owner, repo, label, "d73a4a", "Token or loop anomaly found by the Doctor squad")
        created = await api.create_issue(
            owner, repo, "Doctor: token or loop anomaly", f"{MARKER}\n{body}\n\n{stamp}", labels=[label]
        )
        number = created["number"]
    else:
        number = incident["number"]
        await api.create_issue_comment(owner, repo, number, f"{body}\n\n{stamp}")
    return {"status": "reported", "issue": number, "fingerprint": report["fingerprint"],
            "reported_at": current.isoformat()}
