"""Doctor squad and RTK circuit breaker."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
import yaml
from agents.doctor.core import MARKER, diagnose, load_rows, report_incident
from rtk import Budget, Router
from rtk.breaker import CircuitBreaker, CircuitOpen
from rtk.models import ChatCompletionResponse, Choice, Message, Usage

NOW = datetime(2026, 12, 16, 12, tzinfo=timezone.utc)
CONFIG = yaml.safe_load(open("config/doctor.yaml", encoding="utf-8"))
MODELS = {"roles": {"triage": {"model": "nova-fast"}, "safety": {"model": "qwen-safety"}}}


def row(minutes_ago=10, *, role="triage", model="nova-fast", tokens=1000, run="1", fp=None, **extra):
    return {
        "timestamp": (NOW - timedelta(minutes=minutes_ago)).isoformat(),
        "task_id": "elixpoo-v2-triage",
        "role": role,
        "model": model,
        "total_tokens": tokens,
        "run_id": run,
        "fingerprint": fp or f"fp{minutes_ago}{run}",
        **extra,
    }


def run(rows, **kw):
    return diagnose(rows, config=CONFIG, models=MODELS, cacheable_roles={"triage"}, now=NOW, **kw)


def kinds(report):
    return {a["kind"] for a in report["anomalies"]}


def test_normal_spend_is_healthy_with_totals():
    report = run([row(i, run=str(i)) for i in range(5)] + [row(3, cache="hit", tokens=0, saved_tokens=900)])
    assert report["health"] == "healthy"
    assert report["anomalies"] == [] and report["fingerprint"] == ""
    assert report["totals"]["calls"] == 5 and report["totals"]["tokens"] == 5000
    assert report["cache"]["hits"] == 1 and report["cache"]["saved_tokens"] == 900


def test_missing_or_stale_telemetry_is_unknown_not_healthy(tmp_path):
    assert run([])["health"] == "unknown"
    assert run([row(60 * 72)])["health"] == "unknown"
    assert run([{"role": "triage", "total_tokens": 5}])["health"] == "unknown"  # legacy rows without timestamps
    rows, bad = load_rows(tmp_path / "missing.jsonl")
    assert rows == [] and bad == 0


def test_spikes_name_the_role_run_and_exact_tokens():
    report = run([row(5, tokens=45_000, run="777"), row(6, tokens=20_000, run="777")])
    assert {"call_spike", "run_spike"} <= kinds(report)
    spike = next(a for a in report["anomalies"] if a["kind"] == "call_spike")
    assert spike["observed"] == 45_000 and spike["threshold"] == CONFIG["detectors"]["call_tokens"]
    assert spike["evidence"][0] == {
        "timestamp": (NOW - timedelta(minutes=5)).isoformat(),
        "task_id": "elixpoo-v2-triage",
        "role": "triage",
        "model": "nova-fast",
        "run_id": "777",
        "fingerprint": "fp5777",
        "total_tokens": 45_000,
    }


def test_repeated_calls_across_runs_and_retry_loops_inside_a_run():
    across = run([row(i, run=str(i), fp="same") for i in range(5)])
    assert "repeated_request" in kinds(across) and "retry_loop" not in kinds(across)

    looping = run([row(i, run="9", fp="again") for i in range(3)])
    assert "retry_loop" in kinds(looping)

    storm = run([row(i % 50, run="8", fp=f"f{i}", tokens=10) for i in range(31)])
    assert "retry_storm" in kinds(storm)


def test_invalid_outputs_routing_and_low_cache_rate():
    report = run(
        [row(i, invalid_output=True, run=str(i)) for i in range(3)]
        + [row(30, model="gpt-5", run="x")]
        + [row(40 + i, run=f"c{i}", tokens=10) for i in range(50)]
    )
    assert {"invalid_outputs", "routing_violation", "low_cache_hit_rate"} <= kinds(report)


def test_fingerprint_is_stable_for_the_same_problem():
    first = run([row(5, tokens=45_000, run="1")])
    later = run([row(1, tokens=46_000, run="1")])
    assert first["fingerprint"] and first["fingerprint"] == later["fingerprint"]


class FakeIssues:
    def __init__(self, issues=None, comments=None, fail=False):
        self.issues = issues or []
        self.comments = comments or []
        self.fail = fail
        self.created = []
        self.commented = []

    async def _request(self, method, path, **kwargs):
        if self.fail:
            raise RuntimeError("GitHub is down")
        return self.issues

    async def get_issue_comments(self, owner, repo, number):
        return [{"body": body} for body in self.comments]

    async def ensure_label(self, *args, **kwargs):
        return None

    async def create_issue(self, owner, repo, title, body, *, labels=None):
        self.created.append(body)
        self.issues.append({"number": 42, "body": body})
        return {"number": 42}

    async def create_issue_comment(self, owner, repo, number, body):
        self.commented.append(body)
        self.comments.append(body)
        return {}


async def safe(_text):
    return None


async def report(api, anomaly, now=NOW, safety=safe):
    return await report_incident(
        api, "elixpo/agent.elixpo", anomaly, safety=safety, label="doctor-incident",
        cooldown=timedelta(hours=24), now=now,
    )


@pytest.mark.asyncio
async def test_one_incident_is_opened_then_deduplicated_within_cooldown_then_updated():
    api = FakeIssues()
    anomaly = run([row(5, tokens=45_000, run="777")])

    first = await report(api, anomaly)
    assert first["status"] == "reported" and len(api.created) == 1
    assert MARKER in api.created[0] and "actions/runs/777" in api.created[0] and "45000 tokens" in api.created[0]

    again = await report(api, anomaly, now=NOW + timedelta(hours=1))
    assert again["status"] == "cooldown" and len(api.created) == 1 and api.commented == []

    later = await report(api, anomaly, now=NOW + timedelta(hours=25))
    assert later["status"] == "reported" and len(api.created) == 1 and len(api.commented) == 1

    different = run([row(5, run="1", fp="same"), *[row(i, run=str(i), fp="same") for i in range(6, 10)]])
    changed = await report(api, different, now=NOW + timedelta(hours=26))
    assert changed["status"] == "reported" and len(api.commented) == 2  # new problem, same single issue


@pytest.mark.asyncio
async def test_healthy_reports_nothing_and_failures_do_not_post():
    api = FakeIssues()
    assert (await report(api, run([row(5)])))["status"] == "not_needed"

    async def unsafe(_text):
        raise ValueError("incident report failed safety review")

    anomaly = run([row(5, tokens=45_000)])
    with pytest.raises(ValueError):
        await report(api, anomaly, safety=unsafe)
    with pytest.raises(RuntimeError):
        await report(FakeIssues(fail=True), anomaly)
    assert api.created == [] and api.commented == []


def test_breaker_limits():
    breaker = CircuitBreaker(max_run_tokens=100, max_calls=3, max_repeats=2)
    breaker.record("a", 10)
    breaker.record("a", 10)
    with pytest.raises(CircuitOpen):
        breaker.check("a")
    breaker.check("b")
    breaker.record("b", 10)
    with pytest.raises(CircuitOpen):
        breaker.check("c")  # 3 calls
    big = CircuitBreaker(max_run_tokens=100)
    big.record("a", 150)
    with pytest.raises(CircuitOpen):
        big.check("b")
    CircuitBreaker().check("anything")  # all limits off


class Client:
    def __init__(self):
        self.calls = 0

    async def chat(self, **_):
        self.calls += 1
        return ChatCompletionResponse(
            id="r",
            choices=[Choice(index=0, message=Message(role="assistant", content="bad"), finish_reason="stop")],
            usage=Usage(total_tokens=50),
        )

    async def close(self):
        return None


class Ledger:
    def __init__(self):
        self.rows = []

    def record(self, **row):
        self.rows.append(row)


@pytest.mark.asyncio
async def test_router_stops_a_repeated_request_and_records_fingerprints(monkeypatch):
    monkeypatch.setenv("GITHUB_RUN_ID", "555")
    client, ledger = Client(), Ledger()
    router = Router(
        "t", models=MODELS, api_key="k", budget=Budget("t", limit=10_000), client_factory=lambda *_: client,
        ledger=ledger, breaker=CircuitBreaker(max_repeats=2),
    )
    messages = [Message(role="user", content="same")]

    def reject(_):
        raise ValueError("invalid")

    await router.call("triage", messages, validate=reject)
    await router.call("triage", messages)
    with pytest.raises(CircuitOpen):
        await router.call("triage", messages)
    assert client.calls == 2

    first, second = (r["extra"] for r in ledger.rows)
    assert first["fingerprint"] == second["fingerprint"] and first["run_id"] == "555"
    assert first.get("invalid_output") is True and "invalid_output" not in second
    assert "same" not in str(ledger.rows)  # digests only, never the prompt
