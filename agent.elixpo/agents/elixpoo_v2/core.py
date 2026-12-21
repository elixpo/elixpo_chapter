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


class MetadataAction(BaseModel):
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
    project_fields: dict[str, str] = Field(default_factory=dict)
    assignees: tuple[str, ...] = ()
    reviewers: tuple[str, ...] = ()
    preview_only: bool = True

    @model_validator(mode="after")
    def required_payload(self) -> MetadataAction:
        if self.kind == "rewrite_title" and not self.title:
            raise ValueError("rewrite_title requires title")
        if self.kind == "rewrite_body" and self.body is None:
            raise ValueError("rewrite_body requires body")
        return self

    @field_validator("add_labels", "remove_labels", "assignees", "reviewers")
    @classmethod
    def unique_values(cls, values: tuple[str, ...]) -> tuple[str, ...]:
        return tuple(dict.fromkeys(value.strip() for value in values if value.strip()))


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


def restrict_people(action: MetadataAction, *, maintainers: set[str], author: str) -> MetadataAction:
    """Keep only reviewers and assignees from the configured maintainer list.

    The pull request's author can never be requested as its own reviewer.
    """
    allowed = {name.casefold(): name for name in maintainers}
    reviewers = tuple(
        allowed[name.casefold()]
        for name in action.reviewers
        if name.casefold() in allowed and name.casefold() != author.casefold()
    )
    assignees = tuple(allowed[name.casefold()] for name in action.assignees if name.casefold() in allowed)
    return action.model_copy(update={"reviewers": reviewers, "assignees": assignees})


def restrict_to_allowlists(
    action: MetadataAction, *, labels: set[str], fields: dict[str, set[str]]
) -> tuple[MetadataAction, list[str]]:
    """Drop model-proposed labels and Project field values outside the central allowlist.

    The model is told the allowed values but sometimes blends a field into a
    label (for example the Status option "ready" into "status/ready"). Those
    values are removed, and reported, instead of failing the whole run;
    validate_allowlists stays the final guard.
    """
    dropped = [f"label {name}" for name in (*action.add_labels, *action.remove_labels) if name not in labels]
    kept_fields = {name: value for name, value in action.project_fields.items() if value in fields.get(name, set())}
    dropped += [f"field {name}={value}" for name, value in action.project_fields.items() if name not in kept_fields]
    if not dropped:
        return action, []
    restricted = action.model_copy(
        update={
            "add_labels": tuple(name for name in action.add_labels if name in labels),
            "remove_labels": tuple(name for name in action.remove_labels if name in labels),
            "project_fields": kept_fields,
        }
    )
    return restricted, dropped


def validate_allowlists(action: MetadataAction, *, labels: set[str], fields: dict[str, set[str]]) -> None:
    unknown_labels = (set(action.add_labels) | set(action.remove_labels)) - labels
    if unknown_labels:
        raise ValueError(f"labels are outside the central allowlist: {sorted(unknown_labels)}")
    for name, value in action.project_fields.items():
        if name not in fields or value not in fields[name]:
            raise ValueError(f"unsupported Project field value: {name}={value}")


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
