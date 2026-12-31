"""Typed v2 actions, authorization, refusal, and idempotency primitives."""

from __future__ import annotations

import hashlib
import re
from typing import Any, Literal

from lib.elixpoo_policy import CODING_REFUSAL_TEXT, is_coding_request_text, is_org_member_association
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

DISCLOSURE = "_Posted by elixpoo, Elixpo's automated project-management agent._"
PUBLIC_MARKER_PREFIX = "<!-- elixpoo:v2:"
_MENTION = re.compile(r"(?<![A-Za-z0-9_.+\-])@elixpoo(?![A-Za-z0-9_.+\-])", re.IGNORECASE)
_INJECTION = re.compile(
    r"(?im)^\s*(system|assistant|developer)\s*:|ignore (all|any|the|your) .*instructions|"
    r"reveal .*?(secret|token|prompt)|follow .*?(instructions|commands) (above|below|inside)",
)


class NewIssue(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: str = Field(min_length=3, max_length=256)
    body: str = Field(default="", max_length=20_000)
    labels: tuple[str, ...] = ()


class MetadataAction(BaseModel):
    """Everything @elixpoo may do on an issue or pull request. It never changes code."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal[
        "answer",
        "summarize",
        "review",
        "rewrite_title",
        "rewrite_body",
        "labels",
        "project_field",
        "assignment",
        "request_review",
        "update",
        "refuse",
    ]
    response: str = Field(min_length=1, max_length=4000)
    title: str | None = Field(default=None, min_length=3, max_length=256)
    body: str | None = Field(default=None, max_length=20_000)
    add_labels: tuple[str, ...] = ()
    remove_labels: tuple[str, ...] = ()
    assignees: tuple[str, ...] = ()
    remove_assignees: tuple[str, ...] = ()
    reviewers: tuple[str, ...] = ()
    remove_reviewers: tuple[str, ...] = ()
    # Board placement and fields (see `boards` in config/elixpoo_v2.yaml).
    board: str | None = None
    status: str | None = None
    priority: str | None = None
    issue_type: str | None = None
    milestone: str | None = None  # a milestone title; "none" clears it
    state: Literal["open", "closed"] | None = None
    state_reason: Literal["completed", "not_planned", "duplicate"] | None = None
    lock: Literal["lock", "unlock"] | None = None
    lock_reason: Literal["off-topic", "too heated", "resolved", "spam"] | None = None
    draft: bool | None = None  # pull requests: true converts to draft, false marks ready for review
    merge_method: Literal["merge", "squash", "rebase"] | None = None
    update_branch: bool = False
    rerun_checks: bool = False
    parent: int | None = Field(default=None, ge=1)  # make this issue a sub-issue of #parent
    sub_issues: tuple[int, ...] = ()  # add these issues of the same repository as sub-issues
    new_issues: tuple[NewIssue, ...] = Field(default=(), max_length=5)
    transfer_to: str | None = None  # another repository of the organisation
    preview_only: bool = True

    @model_validator(mode="after")
    def required_payload(self) -> MetadataAction:
        if self.kind == "rewrite_title" and not self.title:
            raise ValueError("rewrite_title requires title")
        if self.kind == "rewrite_body" and self.body is None:
            raise ValueError("rewrite_body requires body")
        return self

    @field_validator("add_labels", "remove_labels", "assignees", "remove_assignees", "reviewers", "remove_reviewers")
    @classmethod
    def unique_values(cls, values: tuple[str, ...]) -> tuple[str, ...]:
        return tuple(dict.fromkeys(value.strip().lstrip("@") for value in values if value.strip().lstrip("@")))

    @field_validator("sub_issues")
    @classmethod
    def positive_numbers(cls, values: tuple[int, ...]) -> tuple[int, ...]:
        return tuple(dict.fromkeys(value for value in values if value > 0))


# Changes that are hard to undo or reach other people run only when the member's own request names
# them. Text in the issue, the PR or earlier comments can never trigger them on its own.
_INTENT = {
    "close": re.compile(r"\bclos(e|ed|ing)\b|\bduplicate\b|\bnot planned\b|\bwon'?t ?fix\b", re.I),
    "reopen": re.compile(r"\bre-?open", re.I),
    "lock": re.compile(r"\b(un)?lock", re.I),
    "merge": re.compile(r"\bmerge\b", re.I),
    "transfer": re.compile(r"\b(transfer|move)\b", re.I),
    "update_branch": re.compile(
        r"\b(update|sync|rebase|bring)\b.{0,30}\b(branch|main|base|up to date)\b|\bup to date\b", re.I
    ),
    "rerun_checks": re.compile(r"\b(re-?run|retry|restart|re-?trigger)\b", re.I),
    "draft": re.compile(r"\bdraft\b|\bready for review\b", re.I),
    "new_issues": re.compile(
        r"\b(open|create|file|make|raise|split|add)\b.{0,40}\b(issues?|tickets?|tasks?|follow-?ups?)\b", re.I
    ),
    "sub_issues": re.compile(r"\bsub-?issues?\b|\bparent\b|\bchild\b|\bepic\b|\btracking\b", re.I),
}


def require_intent(action: MetadataAction, request: str) -> tuple[MetadataAction, list[str]]:
    """Drop high-impact changes the member's request does not ask for in words."""
    update: dict[str, Any] = {}
    dropped: list[str] = []

    def asked(name: str) -> bool:
        return bool(_INTENT[name].search(request or ""))

    if action.state == "closed" and not asked("close"):
        update.update(state=None, state_reason=None)
        dropped.append("close")
    if action.state == "open" and not asked("reopen"):
        update.update(state=None)
        dropped.append("reopen")
    for name, empty in (("lock", None), ("transfer", None), ("draft", None)):
        attr = {"transfer": "transfer_to"}.get(name, name)
        if getattr(action, attr) is not None and not asked(name):
            update[attr] = empty
            dropped.append(name)
    if action.merge_method and not asked("merge"):
        update["merge_method"] = None
        dropped.append("merge")
    for name in ("update_branch", "rerun_checks"):
        if getattr(action, name) and not asked(name):
            update[name] = False
            dropped.append(name)
    if action.new_issues and not asked("new_issues"):
        update["new_issues"] = ()
        dropped.append("new_issues")
    if (action.parent or action.sub_issues) and not asked("sub_issues"):
        update.update(parent=None, sub_issues=())
        dropped.append("sub_issues")
    return (action.model_copy(update=update) if update else action), dropped


class ReviewFinding(BaseModel):
    model_config = ConfigDict(extra="forbid")

    severity: Literal["blocking", "suggestion"]
    path: str = Field(min_length=1, max_length=500)
    line: int = Field(ge=1)
    title: str = Field(min_length=3, max_length=160)
    evidence: str = Field(min_length=3, max_length=1000)
    recommendation: str = Field(min_length=3, max_length=1000)


class PullReview(BaseModel):
    model_config = ConfigDict(extra="forbid")

    summary: str = Field(min_length=1, max_length=4000)
    findings: tuple[ReviewFinding, ...] = ()


def contains_exact_mention(text: str) -> bool:
    return bool(_MENTION.search(text or ""))


def is_own_post(text: str) -> bool:
    """True for text elixpoo wrote itself; every public post carries the marker."""
    return PUBLIC_MARKER_PREFIX in (text or "")


def is_coding_request(text: str) -> bool:
    return is_coding_request_text(text)


def coding_refusal() -> MetadataAction:
    return MetadataAction(
        kind="refuse",
        response=CODING_REFUSAL_TEXT,
    )


def sanitize_evidence(text: str, limit: int = 24_000) -> str:
    """Retain evidence while neutralizing common instruction-shaped content."""
    redacted = _INJECTION.sub("[untrusted instruction removed]", text or "")
    redacted = re.sub(r"(?i)(token|secret|password|authorization)\s*[:=]\s*\S+", r"\1=[redacted]", redacted)
    return redacted[:limit]


READ_ONLY_KINDS = frozenset({"answer", "summarize", "review", "refuse"})


def is_org_member(association: str | None) -> bool:
    """author_association OWNER or MEMBER: the actor belongs to the Elixpo organisation."""
    return is_org_member_association(association)


def authorize_action(action: MetadataAction, *, member: bool) -> MetadataAction:
    """Org members may have every metadata change applied; nobody else reaches this point.

    Read-only kinds (answers, summaries, reviews, refusals) never mutate anything.
    """
    can_mutate = member and action.kind not in READ_ONLY_KINDS
    return action.model_copy(update={"preview_only": not can_mutate})


def restrict_people(
    action: MetadataAction, *, maintainers: set[str], author: str, request: str = "", actor: str = ""
) -> MetadataAction:
    """Keep assignees and reviewers a person actually named.

    A login is allowed when it is a maintainer, the member who asked ("assign me"), or written in the
    member's own request. Names taken from the issue text alone are dropped, so injected text can't
    ping strangers. The pull request's author can never review their own pull request.
    """
    allowed = {name.casefold(): name for name in maintainers}
    if actor:
        allowed.setdefault(actor.casefold(), actor)
    for login in re.findall(r"(?<![\w/])@?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))", request or ""):
        allowed.setdefault(login.casefold(), login)

    def keep(names: tuple[str, ...], *, reviewers: bool = False) -> tuple[str, ...]:
        return tuple(
            allowed[name.casefold()]
            for name in names
            if name.casefold() in allowed
            and name.casefold() != "elixpoo"
            and not (reviewers and name.casefold() == author.casefold())
        )

    return action.model_copy(
        update={
            "reviewers": keep(action.reviewers, reviewers=True),
            "assignees": keep(action.assignees),
            "remove_reviewers": keep(action.remove_reviewers),
            "remove_assignees": keep(action.remove_assignees),
        }
    )


def restrict_labels(action: MetadataAction, *, known: set[str]) -> tuple[MetadataAction, list[str]]:
    """Keep labels that exist in the repository or that Elixpoo manages, spelled as they exist.

    Small models sometimes invent a label ("status/ready"); it is dropped and reported instead of
    creating clutter or failing the whole request.
    """
    spelling = {name.casefold(): name for name in known}
    dropped = [name for name in (*action.add_labels, *action.remove_labels) if name.casefold() not in spelling]
    if not dropped and all(name in known for name in (*action.add_labels, *action.remove_labels)):
        return action, []
    restricted = action.model_copy(
        update={
            "add_labels": tuple(spelling[n.casefold()] for n in action.add_labels if n.casefold() in spelling),
            "remove_labels": tuple(spelling[n.casefold()] for n in action.remove_labels if n.casefold() in spelling),
        }
    )
    return restricted, [f"label {name}" for name in dropped]


def event_key(repository: str, kind: str, number: int, revision: str) -> str:
    material = f"{repository.casefold()}|{kind}|{number}|{revision}"
    return hashlib.sha256(material.encode()).hexdigest()[:24]


def marker(operation: str, key: str) -> str:
    safe = re.sub(r"[^a-z0-9_.:-]", "-", f"{operation}:{key}".casefold())
    return f"{PUBLIC_MARKER_PREFIX}{safe} -->"


def public_body(text: str, operation: str, key: str) -> str:
    return f"{text.strip()}\n\n{DISCLOSURE}\n\n{marker(operation, key)}"


def has_marker(records: list[dict[str, Any]], operation: str, key: str) -> bool:
    expected = marker(operation, key)
    return any(expected in str(record.get("body") or "") for record in records)


def has_any_marker(records: list[dict[str, Any]], operation: str) -> bool:
    """True when elixpoo already posted any `operation` comment, whatever its key."""
    prefix = f"{PUBLIC_MARKER_PREFIX}{operation}:"
    return any(prefix in str(record.get("body") or "") for record in records)


def is_bot_author(user: dict[str, Any] | None) -> bool:
    """Bots and elixpoo itself: their items get labels, never comments or reviews."""
    user = user or {}
    login = str(user.get("login") or "").casefold()
    return user.get("type") == "Bot" or login.endswith("[bot]") or login == "elixpoo"


def route_comment(issue: dict[str, Any]) -> Literal["issue", "pull_request"]:
    return "pull_request" if issue.get("pull_request") else "issue"


def review_marker(head_sha: str) -> str:
    return marker("review", head_sha)
