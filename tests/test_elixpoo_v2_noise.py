"""Elixpoo posts only comments a person needs: no summaries, no repeats, no bot chatter."""

from __future__ import annotations

import asyncio

import pytest
from agents.elixpoo_v2 import __main__ as cli
from agents.elixpoo_v2.core import PullReview, ReviewFinding, is_bot_author
from agents.elixpoo_v2.model import Classification
from rtk.model_audit import problems

ASK = "Please add the steps that reproduce this."
HUMAN = {"login": "someone", "type": "User"}


class FakeApi:
    def __init__(self, comments=None):
        self.comments = list(comments or [])
        self.posted: list[str] = []
        self.reviews: list[str] = []

    async def get_issue_comments(self, owner, repo, number):
        return self.comments

    async def create_issue_comment(self, owner, repo, number, body):
        self.posted.append(body)
        self.comments.append({"body": body})

    async def get_pull_reviews(self, owner, repo, number):
        return [{"body": body} for body in self.reviews]

    async def get_pull_files(self, owner, repo, number):
        return [{"filename": "app.py", "status": "modified", "changes": 3}]

    async def get_pull_diff(self, owner, repo, number):
        return "diff --git a/app.py b/app.py"

    async def _request(self, method, path, **kwargs):
        return []

    async def create_pull_review(self, owner, repo, number, body, event):
        self.reviews.append(body)
        return {"html_url": "https://example.invalid/review"}


@pytest.fixture
def quiet_model(monkeypatch):
    """Stub every model call and label write; the classification is set per test."""
    state = {"result": Classification(needs_human=True, human_message=ASK)}

    async def classify(router, evidence, labels, fields):
        return state["result"]

    async def nothing(*args, **kwargs):
        return None

    monkeypatch.setattr(cli, "classify", classify)
    monkeypatch.setattr(cli, "safety_check", nothing)
    monkeypatch.setattr(cli, "_ensure_and_apply_labels", nothing)
    monkeypatch.setattr(cli, "_allowlists", lambda config: (set(), {}))
    return state


def _event(kind: str, user=HUMAN, updated_at="2026-12-15T06:00:00Z") -> dict:
    subject = {"number": 7, "title": "t", "body": "b", "user": user, "updated_at": updated_at, "labels": []}
    return {"repository": {"full_name": "elixpo/demo", "private": False}, kind: subject}


def _triage(api, event) -> dict:
    return asyncio.run(cli.triage_one(api, None, event, {}))


def test_triage_asks_once_per_issue_even_after_edits(quiet_model) -> None:
    api = FakeApi()
    assert _triage(api, _event("issue"))["commented"]
    # An edit changes updated_at; that used to produce a second comment.
    assert not _triage(api, _event("issue", updated_at="2026-12-15T07:00:00Z"))["commented"]
    assert len(api.posted) == 1 and ASK in api.posted[0]


def test_triage_never_comments_on_pull_requests_or_bot_items(quiet_model) -> None:
    api = FakeApi()
    assert not _triage(api, _event("pull_request"))["commented"]
    assert _triage(api, _event("issue", user={"login": "elixpoo", "type": "User"}))["status"] == "skipped"
    assert _triage(api, _event("issue", user={"login": "dependabot[bot]", "type": "Bot"}))["status"] == "skipped"
    assert api.posted == []


def test_triage_spends_no_model_call_on_bot_items(quiet_model, monkeypatch) -> None:
    async def fail(*args, **kwargs):
        raise AssertionError("bot items must not reach the model")

    monkeypatch.setattr(cli, "classify", fail)
    assert _triage(FakeApi(), _event("pull_request", user={"login": "dependabot[bot]", "type": "Bot"}))[
        "reason"
    ] == "bot-authored item"


def test_triage_stays_silent_when_nothing_is_missing(quiet_model) -> None:
    quiet_model["result"] = Classification(labels=(), needs_human=False, human_message="")
    api = FakeApi()
    assert not _triage(api, _event("issue"))["commented"]
    assert api.posted == []


def _pull_event(user=HUMAN) -> dict:
    pull = {"number": 9, "title": "t", "body": "", "user": user, "head": {"sha": "abc"}, "base": {"ref": "main"}}
    return {"repository": {"full_name": "elixpo/demo"}, "pull_request": pull}


def _review(monkeypatch, api, event, findings=(), key="k1") -> dict:
    async def review_pull(router, evidence):
        return PullReview(summary="Reviewed.", findings=tuple(findings))

    async def nothing(*args, **kwargs):
        return {}

    monkeypatch.setattr(cli, "review_pull", review_pull)
    monkeypatch.setattr(cli, "safety_check", nothing)
    monkeypatch.setattr(cli, "_repo_guidance", nothing)
    return asyncio.run(cli.review_one(api, None, event, key=key))


def test_requested_review_is_posted_even_without_findings(monkeypatch) -> None:
    api = FakeApi()
    assert _review(monkeypatch, api, _pull_event())["findings"] == 0
    assert len(api.reviews) == 1 and "No blocking problems" in api.reviews[0]


def test_requested_review_lists_findings(monkeypatch) -> None:
    finding = ReviewFinding(
        severity="blocking", path="app.py", line=3, title="Unchecked input",
        evidence="The value is used before validation.", recommendation="Validate it first.",
    )
    api = FakeApi()
    assert _review(monkeypatch, api, _pull_event(), [finding])["findings"] == 1
    assert len(api.reviews) == 1 and "Unchecked input" in api.reviews[0]


def test_one_request_gives_one_review(monkeypatch) -> None:
    api = FakeApi()
    _review(monkeypatch, api, _pull_event())
    assert _review(monkeypatch, api, _pull_event())["status"] == "duplicate"
    _review(monkeypatch, api, _pull_event(), key="k2")
    assert len(api.reviews) == 2


def test_automatic_review_mode_does_nothing(capsys) -> None:
    assert asyncio.run(cli._run("review")) == 0
    assert "reviews run on request" in capsys.readouterr().out


def test_bot_author_detection() -> None:
    assert is_bot_author({"login": "elixpoo"})
    assert is_bot_author({"login": "github-actions[bot]"})
    assert is_bot_author({"login": "renovate", "type": "Bot"})
    assert not is_bot_author({"login": "Circuit-Overtime", "type": "User"})
    assert not is_bot_author(None)


def test_model_audit_flags_paid_only_and_missing_models() -> None:
    catalog = [
        {"name": "amazon/nova-micro-v1", "aliases": ["nova-fast"], "paid_only": True},
        {"name": "openai/gpt-5.4-nano", "aliases": ["gpt-5.4-nano"], "paid_only": False},
    ]
    found = problems({"triage": "nova-fast", "summarize": "openai/gpt-5.4-nano", "x": "gone"}, catalog)
    assert found == [
        "triage: nova-fast (amazon/nova-micro-v1) is paid-only",
        "x: gone is not in the Pollinations catalog",
    ]


def test_merge_summary_is_deterministic() -> None:
    pull = {"title": "fix: quiet  triage", "body": "<!-- template -->\n\nStops duplicate\ncomments.\n\nMore detail."}
    assert cli.merge_summary(pull) == "fix: quiet triage. Stops duplicate comments."
    assert cli.merge_summary({"title": "t", "body": None}) == "t"
    assert len(cli.merge_summary({"title": "x" * 900})) == 600


def test_structured_result_ignores_echoed_evidence_keys() -> None:
    from types import SimpleNamespace

    from agents.elixpoo_v2.model import _structured

    args = '{"kind": "issue", "labels": ["bug"], "needs_human": false, "human_message": ""}'
    call = SimpleNamespace(function=SimpleNamespace(arguments=args))
    response = SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(tool_calls=[call]))])
    assert _structured(response, Classification, "record_classification").labels == ("bug",)
    bad = SimpleNamespace(function=SimpleNamespace(arguments='{"labels": "not-a-list", "needs_human": "maybe"}'))
    response.choices[0].message.tool_calls = [bad]
    with pytest.raises(ValueError):
        _structured(response, Classification, "record_classification")
