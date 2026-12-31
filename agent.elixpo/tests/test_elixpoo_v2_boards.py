"""Triage fills boards, priority, status and type; @elixpoo can do any non-code change it is asked for."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
import yaml
from agents.elixpoo_v2 import __main__ as cli
from agents.elixpoo_v2.boards import BoardConfig, Placement
from agents.elixpoo_v2.core import MetadataAction
from agents.elixpoo_v2.model import Classification

CONFIG = yaml.safe_load((Path(__file__).resolve().parents[1] / "config/elixpoo_v2.yaml").read_text())
HUMAN = {"login": "someone", "type": "User"}


class FakeBoards:
    def __init__(self, placement: Placement | None = None):
        self.config = BoardConfig.load(CONFIG)
        self.where = placement or Placement()
        self.added: list[str] = []
        self.removed: list[str] = []
        self.options: list[tuple[str, str, str]] = []

    async def placement(self, node_id):
        return self.where

    async def add(self, board, content_id):
        self.added.append(board.name)
        return "ITEM"

    async def remove(self, board, item_id):
        self.removed.append(board.name)

    async def set_option(self, board, item_id, field, option):
        self.options.append((board.name, field, option))
        return True


class FakeApi:
    def __init__(self, members=(), pull=None, labels=()):
        self.members = {m.casefold() for m in members}
        self.updates: list[dict] = []
        self.requests: list[tuple[str, str, dict]] = []
        self.comments: list[dict] = []
        self.label_sets: list[set] = []
        self.pull = pull or {}
        self.repo_labels = list(labels)

    async def _request(self, method, path, **kwargs):
        self.requests.append((method, path, kwargs.get("json") or kwargs.get("params") or {}))
        if path.startswith("/orgs/"):
            if path.rsplit("/", 1)[-1].casefold() in self.members:
                return {}
            raise RuntimeError("404")
        if path.endswith("/labels"):
            return [{"name": n} for n in self.repo_labels]
        if path.endswith("/assignees") and method == "POST":
            return {"assignees": [{"login": n} for n in kwargs["json"]["assignees"] if n != "nobody"]}
        if path.endswith("/milestones"):
            return [{"title": "v2.0", "number": 5}]
        return {}

    async def update_issue(self, owner, repo, number, **fields):
        self.updates.append(fields)

    async def ensure_label(self, *args):
        return None

    async def get_issue_comments(self, owner, repo, number):
        return self.comments

    async def create_issue_comment(self, owner, repo, number, body):
        self.comments.append({"body": body})
        return {"html_url": "https://example.invalid/c"}

    async def get_pull(self, owner, repo, number):
        return self.pull

    async def request_reviewers(self, owner, repo, number, reviewers):
        self.requests.append(("POST", "reviewers", {"reviewers": reviewers}))

    async def create_issue(self, owner, repo, title, body, *, labels=None):
        return {"number": 99}

    async def graphql(self, query, variables):
        self.requests.append(("GRAPHQL", query.split("(")[0].split("{")[-1].strip(), variables))
        return {}


@pytest.fixture
def model(monkeypatch):
    state = {"classification": Classification(board="Bugs", type="bug", priority="high",
                                              labels=("area/frontend", "made-up")),
             "action": MetadataAction(kind="answer", response="Hi."), "calls": 0}

    async def classify(router, evidence, options):
        state["calls"] += 1
        state["options"] = options
        return state["classification"]

    async def plan_response(router, evidence):
        state["calls"] += 1
        return state["action"]

    async def nothing(*args, **kwargs):
        return None

    monkeypatch.setattr(cli, "classify", classify)
    monkeypatch.setattr(cli, "plan_response", plan_response)
    monkeypatch.setattr(cli, "safety_check", nothing)
    return state


def _issue_event(labels=(), pull=False, **extra):
    subject = {"number": 7, "id": 70, "node_id": "I_7", "title": "Menu breaks", "body": "b", "user": HUMAN,
               "labels": [{"name": n} for n in labels], "state": "open", **extra}
    return {"repository": {"full_name": "elixpo/demo"}, ("pull_request" if pull else "issue"): subject}


def test_new_issue_gets_board_priority_status_type_and_area(model) -> None:
    api, boards = FakeApi(), FakeBoards()
    result = asyncio.run(cli.triage_one(api, None, _issue_event(labels=("needs-triage",)), CONFIG, boards))
    assert result["board"] == "Bugs" and result["priority"] == "high" and result["type"] == "bug"
    labels = set(api.updates[-1]["labels"]) if "labels" in api.updates[-1] else set(api.updates[0]["labels"])
    assert {"BUGS", "HIGH", "TYPE: BUG", "area/frontend"} <= labels
    assert "needs-triage" not in labels and "made-up" not in labels
    assert {"type": "Bug"} in api.updates
    assert boards.added == ["Bugs"]
    assert ("Bugs", "Status", "Todo") in boards.options and ("Bugs", "Priority", "High") in boards.options
    assert set(model["options"]["boards"]) == {"Bugs", "Feature", "Support", "Dev"}


def test_a_fully_triaged_item_costs_no_model_call_and_keeps_human_choices(model) -> None:
    where = Placement(issue_type="Feature", items={2: {"id": "X", "status": "In Progress", "priority": "Low"}})
    api, boards = FakeApi(), FakeBoards(where)
    event = _issue_event(labels=("FEATURE", "LOW", "TYPE: FEATURE", "area/backend"))
    result = asyncio.run(cli.triage_one(api, None, event, CONFIG, boards))
    assert model["calls"] == 0 and not result["model_call"]
    assert api.updates == [] and boards.added == [] and boards.options == []


def test_pull_requests_get_in_progress_and_no_issue_type(model) -> None:
    model["classification"] = Classification(board="Dev", type="maintenance", priority="medium")
    api, boards = FakeApi(), FakeBoards()
    result = asyncio.run(cli.triage_one(api, None, _issue_event(pull=True), CONFIG, boards))
    assert result["board"] == "Dev"
    assert not any("type" in update for update in api.updates)
    assert ("Dev", "Status", "In Progress") in boards.options


def test_legacy_priority_label_counts_as_a_choice(model) -> None:
    model["classification"] = Classification(board="Bugs", type="bug", priority="urgent")
    api, boards = FakeApi(), FakeBoards()
    result = asyncio.run(cli.triage_one(api, None, _issue_event(labels=("priority/low",)), CONFIG, boards))
    assert result["priority"] == "low"
    assert ("Bugs", "Priority", "Low") in boards.options


def _comment(body, pull=False, **subject_extra):
    event = _issue_event(pull=False, **subject_extra)
    if pull:
        event["issue"]["pull_request"] = {"url": "x"}
    event.update({"comment": {"id": 11, "body": body, "author_association": "MEMBER"},
                  "sender": {"login": "Circuit-Overtime"}})
    return event


def _mention(api, event, boards=None):
    return asyncio.run(cli.mention_one(api, None, event, CONFIG, boards))


def test_mention_closes_moves_board_and_sets_priority(model) -> None:
    model["action"] = MetadataAction(kind="update", response="ok", state="closed", state_reason="not_planned",
                                     board="Support", priority="low", status="Done", milestone="v2.0")
    where = Placement(items={3: {"id": "OLD", "status": "Todo", "priority": "High"}})
    api, boards = FakeApi(labels=("BUGS", "HIGH")), FakeBoards(where)
    event = _comment("@elixpoo close this as not planned, move it to Support, low priority, done, milestone v2.0",
                     )
    event["issue"]["labels"] = [{"name": "BUGS"}, {"name": "HIGH"}]
    result = _mention(api, event, boards)
    assert {"state": "closed", "state_reason": "not_planned"} in api.updates
    assert {"milestone": 5} in api.updates
    assert boards.removed == ["Bugs"] and boards.added == ["Support"]
    assert ("Support", "Status", "Done") in boards.options and ("Support", "Priority", "Low") in boards.options
    labels = next(u["labels"] for u in api.updates if "labels" in u)
    assert "SUPPORT" in labels and "LOW" in labels and "BUGS" not in labels and "HIGH" not in labels
    reply = api.comments[-1]["body"]
    assert "closed it as not planned" in reply and "Support board" in reply and result["failed"] == []


def test_mention_never_closes_or_merges_unless_asked(model) -> None:
    model["action"] = MetadataAction(kind="update", response="ok", state="closed", merge_method="squash",
                                     add_labels=("bug",))
    api = FakeApi(labels=("bug",), pull={"draft": False, "mergeable_state": "clean", "node_id": "PR"})
    _mention(api, _comment("@elixpoo label this a bug", pull=True))
    assert not any("state" in u for u in api.updates)
    assert not any(path.endswith("/merge") for _, path, _ in api.requests)


def test_merge_reports_why_github_refuses(model) -> None:
    model["action"] = MetadataAction(kind="update", response="ok", merge_method="squash")
    api = FakeApi(pull={"draft": False, "mergeable_state": "blocked", "node_id": "PR", "head": {"sha": "s"}})
    result = _mention(api, _comment("@elixpoo merge this", pull=True))
    assert not any(path.endswith("/merge") for _, path, _ in api.requests)
    assert "a required review or check is missing" in api.comments[-1]["body"]
    assert result["failed"]

    api = FakeApi(pull={"draft": False, "mergeable_state": "clean", "node_id": "PR", "head": {"sha": "s"}})
    _mention(api, _comment("@elixpoo merge this", pull=True))
    assert ("PUT", "/repos/elixpo/demo/pulls/7/merge", {"merge_method": "squash"}) in api.requests
    assert "Merged it (squash)." in api.comments[-1]["body"]


def test_assign_reports_people_github_skipped(model) -> None:
    model["action"] = MetadataAction(kind="assignment", response="ok", assignees=("newcontrib", "nobody"))
    api = FakeApi()
    _mention(api, _comment("@elixpoo assign @newcontrib and @nobody"))
    reply = api.comments[-1]["body"]
    assert reply.startswith("Assigned @newcontrib.") and "@nobody" in reply and "only assigns" in reply


def test_follow_up_issues_and_sub_issues(model) -> None:
    model["action"] = MetadataAction(kind="update", response="ok", new_issues=({"title": "Write the docs"},),
                                     parent=2)
    api = FakeApi()
    _mention(api, _comment("@elixpoo open a follow-up issue for the docs and make this a sub-issue of #2"))
    assert ("POST", "/repos/elixpo/demo/issues/2/sub_issues", {"sub_issue_id": 70}) in api.requests
    assert "opened #99 (Write the docs)" in api.comments[-1]["body"]


def test_recent_sweep_triages_only_items_created_in_the_window(model, monkeypatch) -> None:
    seen: list[int] = []

    async def triage(api, router, event, config, boards, *, may_comment):
        seen.append((event.get("pull_request") or event.get("issue"))["number"])
        return {"model_call": True, "board": "Dev"}

    class ListApi(FakeApi):
        async def _request(self, method, path, **kwargs):
            assert kwargs["params"]["since"] == "2027-01-01T00:00:00Z"
            return [
                {"number": 1, "created_at": "2027-01-01T01:00:00Z", "user": HUMAN, "pull_request": {}},
                {"number": 2, "created_at": "2026-11-01T00:00:00Z", "user": HUMAN},  # old, only updated
                {"number": 3, "created_at": "2027-01-01T02:00:00Z", "user": {"login": "x[bot]", "type": "Bot"}},
            ]

    monkeypatch.setattr(cli, "triage_one", triage)
    report = asyncio.run(cli.triage_sweep(ListApi(), None, CONFIG, FakeBoards(), org="elixpo", repos=["demo"],
                                          limit=10, dry_run=False, since="2027-01-01T00:00:00Z"))
    assert seen == [1] and report["count"] == 1
    assert cli._since("") == "" and cli._since("3").endswith("Z")
