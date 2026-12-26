"""@elixpoo mentions: only organisation members can direct it, and it applies what they ask."""

from __future__ import annotations

import asyncio

import pytest
from agents.elixpoo_v2 import __main__ as cli
from agents.elixpoo_v2.core import MetadataAction

CONFIG = {
    "maintainers": ["Circuit-Overtime", "ez-vivek"],
    "labels": {"type": ["bug", "documentation"]},
    "project_fields": {"status": ["triage"]},
}


class FakeApi:
    def __init__(self, members=()):
        self.members = {name.casefold() for name in members}
        self.comments: list[dict] = []
        self.updates: list[dict] = []
        self.reviewers: list[list[str]] = []
        self.labels_applied: list[set] = []

    async def _request(self, method, path, **kwargs):
        if path.startswith("/orgs/"):
            if path.rsplit("/", 1)[-1].casefold() in self.members:
                return {}
            raise RuntimeError("404")
        return []

    async def get_issue_comments(self, owner, repo, number):
        return self.comments

    async def create_issue_comment(self, owner, repo, number, body):
        self.comments.append({"body": body})
        return {"html_url": "https://example.invalid/c"}

    async def update_issue(self, owner, repo, number, **fields):
        self.updates.append(fields)

    async def request_reviewers(self, owner, repo, number, reviewers):
        self.reviewers.append(reviewers)


@pytest.fixture
def planned(monkeypatch):
    state = {"action": MetadataAction(kind="answer", response="Hi."), "calls": 0}

    async def plan_response(router, evidence):
        state["calls"] += 1
        state["evidence"] = evidence
        return state["action"]

    async def nothing(*args, **kwargs):
        return None

    async def labels(api, owner, repo, number, subject, wanted, config):
        api.labels_applied.append(wanted)

    monkeypatch.setattr(cli, "plan_response", plan_response)
    monkeypatch.setattr(cli, "safety_check", nothing)
    monkeypatch.setattr(cli, "_ensure_and_apply_labels", labels)
    return state


def _comment_event(body: str, actor: str, association: str, pull: bool = True) -> dict:
    subject = {"number": 4, "title": "old", "body": "b", "user": {"login": "contributor"}, "labels": []}
    if pull:
        subject["pull_request"] = {"url": "x"}
    return {
        "repository": {"full_name": "elixpo/demo"},
        "issue": subject,
        "comment": {"id": 11, "body": body, "author_association": association},
        "sender": {"login": actor},
    }


def _mention(api, event):
    return asyncio.run(cli.mention_one(api, None, event, CONFIG))


def test_non_members_get_one_polite_pointer_and_no_model_call(planned) -> None:
    api = FakeApi()
    result = _mention(api, _comment_event("@elixpoo retitle this", "contributor", "CONTRIBUTOR"))
    assert result["status"] == "guest"
    assert planned["calls"] == 0 and api.updates == []
    reply = api.comments[-1]["body"]
    assert "@contributor" in reply and "maintainer" in reply and "discord.gg" in reply
    again = _mention(api, _comment_event("@elixpoo please?", "contributor", "NONE"))
    assert again["status"] == "ignored" and len(api.comments) == 1


def test_membership_api_is_the_fallback(planned) -> None:
    api = FakeApi(members={"ez-vivek"})
    result = _mention(api, _comment_event("@elixpoo hello", "ez-vivek", "CONTRIBUTOR"))
    assert result["status"] == "complete"


def test_member_update_applies_every_requested_change(planned) -> None:
    planned["action"] = MetadataAction(
        kind="update",
        response="Updated the title and description.",
        title="feat: clear title",
        body="Structured body",
        add_labels=("documentation",),
        reviewers=("ez-vivek", "outsider"),
    )
    api = FakeApi()
    result = _mention(api, _comment_event("@elixpoo tidy this PR and ask for review", "Circuit-Overtime", "MEMBER"))
    assert result["applied"] == ["title", "body", "labels", "reviewers"]
    assert {"title": "feat: clear title"} in api.updates and {"body": "Structured body"} in api.updates
    assert api.reviewers == [["ez-vivek"]]
    assert "@ez-vivek" in api.comments[-1]["body"]
    assert planned["evidence"]["maintainers"] == ["Circuit-Overtime", "ez-vivek"]


def test_member_code_request_gets_the_refusal(planned) -> None:
    api = FakeApi()
    result = _mention(api, _comment_event("@elixpoo fix this bug in the code", "Circuit-Overtime", "OWNER"))
    assert result["action"] == "refuse" and planned["calls"] == 0
    assert "doesn't change code directly" in api.comments[-1]["body"]
    assert api.updates == []


def test_review_request_on_an_issue_is_answered_not_run(planned) -> None:
    planned["action"] = MetadataAction(kind="review", response="Reviewing.")
    api = FakeApi()
    result = _mention(api, _comment_event("@elixpoo review", "Circuit-Overtime", "MEMBER", pull=False))
    assert result["action"] == "answer"
    assert "pull requests" in api.comments[-1]["body"]


def test_answers_never_change_anything_and_replies_match_what_was_done(planned) -> None:
    planned["action"] = MetadataAction(kind="answer", response="It adds tests.", title="old", body="b")
    api = FakeApi()
    result = _mention(api, _comment_event("@elixpoo what does this change?", "Circuit-Overtime", "MEMBER"))
    assert result["applied"] == [] and api.updates == []
    assert api.comments[-1]["body"].startswith("It adds tests.")

    planned["action"] = MetadataAction(kind="rewrite_title", response="Claims a reviewer too.", title="old")
    api = FakeApi()
    _mention(api, _comment_event("@elixpoo retitle", "Circuit-Overtime", "MEMBER"))
    assert api.updates == []
    assert "couldn't work out a specific change" in api.comments[-1]["body"]

    planned["action"] = MetadataAction(kind="update", response="x", title="feat: new", reviewers=("ez-vivek",))
    api = FakeApi()
    _mention(api, _comment_event("@elixpoo retitle and ask vivek", "Circuit-Overtime", "MEMBER"))
    assert api.comments[-1]["body"].startswith("Updated the title and requested a review from @ez-vivek.")


def test_new_text_is_safety_checked_before_anything_is_written(planned, monkeypatch) -> None:
    checked: list[str] = []

    async def unsafe_body(router, text):
        checked.append(text)
        if "Structured body" in text:
            raise ValueError("public response failed safety review")

    monkeypatch.setattr(cli, "safety_check", unsafe_body)
    planned["action"] = MetadataAction(kind="update", response="Rewrote the description.", body="Structured body")
    api = FakeApi()
    with pytest.raises(ValueError):
        _mention(api, _comment_event("@elixpoo improve the description", "Circuit-Overtime", "MEMBER", pull=False))
    assert checked and "Structured body" in checked[0]
    assert api.updates == [] and api.comments == []


def test_safety_rules_are_precise() -> None:
    from agents.elixpoo_v2.model import SAFETY_SYSTEM

    # Vague rules made the model block "Rewrote the description."; keep the list explicit.
    phrases = ("Answer UNSAFE only if", "Reveals a secret", "rewrote, edited, labelled", "naming it (GITHUB_TOKEN)")
    for phrase in phrases:
        assert phrase in SAFETY_SYSTEM


def _subject_event(
    *,
    author: str,
    author_association: str,
    sender: str,
    title: str = "Title",
    body: str = "@elixpoo retitle this",
    pull: bool = False,
) -> dict:
    key = "pull_request" if pull else "issue"
    subject = {
        "number": 9,
        "title": title,
        "body": body,
        "user": {"login": author},
        "author_association": author_association,
        "labels": [],
    }
    return {
        "repository": {"full_name": "elixpo/demo"},
        key: subject,
        "sender": {"login": sender},
    }


@pytest.mark.parametrize("pull", [False, True])
def test_member_editing_outsider_title_or_body_is_ignored(planned, pull: bool) -> None:
    api = FakeApi(members={"Circuit-Overtime"})
    event = _subject_event(author="outsider", author_association="CONTRIBUTOR", sender="Circuit-Overtime", pull=pull)
    result = _mention(api, event)
    assert result["status"] == "ignored"
    assert planned["calls"] == 0
    assert api.updates == []
    assert api.comments == []


def test_member_editing_member_body_still_works(planned) -> None:
    planned["action"] = MetadataAction(kind="update", response="Updated.", title="feat: better title")
    api = FakeApi(members={"Circuit-Overtime", "ez-vivek"})
    event = _subject_event(author="ez-vivek", author_association="MEMBER", sender="Circuit-Overtime", pull=False)
    result = _mention(api, event)
    assert result["status"] == "complete"
    assert planned["calls"] == 1
    assert {"title": "feat: better title"} in api.updates


def test_non_member_sender_on_body_still_gets_guest_reply(planned) -> None:
    api = FakeApi()
    event = _subject_event(author="outsider", author_association="NONE", sender="outsider", pull=False)
    result = _mention(api, event)
    assert result["status"] == "guest"
    assert planned["calls"] == 0
    assert api.updates == []
    assert len(api.comments) == 1
    assert "@outsider" in api.comments[0]["body"]
