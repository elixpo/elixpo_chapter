"""Shared deterministic product boundaries for every Elixpoo public surface."""

from __future__ import annotations

import re

# Asking for code to be written or changed. A code target (source, file,
# function...) or creating a branch, commit or pull request is always coding.
_CODE_CHANGE = re.compile(
    r"\b(fix|solve|implement|build|develop|code|patch|write|change|edit|modify|refactor|update)\b.{0,50}"
    r"\b(code|source|implementation|files?|functions?|components?|modules?|tests?|workflows?)\b|"
    r"\b(open|create|push|raise)\b.{0,30}\b(branch|commit|pull request|pr)\b|"
    r"\bcommit\b.{0,30}\b(this|the|a|changes?|fix)\b",
    re.IGNORECASE | re.DOTALL,
)
# "Fix this bug" or "solve the issue" is coding too, unless the request is
# about metadata: "fix the title of this issue" is a title rewrite.
_SOLVE = re.compile(
    r"\b(fix|solve|implement|patch|resolve)\b.{0,50}\b(bug|issue|problem|error|crash)\b",
    re.IGNORECASE | re.DOTALL,
)
_METADATA = re.compile(
    r"\b(title|description|body|labels?|assign\w*|reviewers?|review|milestone|project|board|priority|type|"
    r"close|reopen|lock|merge|transfer|move|draft|sub-?issues?|duplicate|status)\b",
    re.IGNORECASE,
)

CODING_REFUSAL_TEXT = (
    "Elixpoo doesn't change code directly: it never edits files, pushes commits, creates branches or opens "
    "pull requests. A human contributor makes code changes. Everything else on an issue or pull request I can do: "
    "review it, rewrite the title or description, set labels, assignees, reviewers, board, priority, type and "
    "milestone, close, reopen or lock it, open follow-up issues, and merge or update a pull request that is ready."
)

DISCORD_INVITE = "https://discord.gg/PpUYZy65G8"


def guest_reply_text(author: str) -> str:
    """The fixed, polite reply to an @elixpoo mention from outside the organisation."""
    greeting = f"Hi @{author}, thanks" if author else "Thanks"
    return (
        f"{greeting} for reaching out! 👋 elixpoo takes requests only from Elixpo maintainers, so it can't act "
        "on this one itself.\n\n"
        "- **Need a review or a hand?** Mention any maintainer here and they'll pick it up.\n"
        f"- **Want a quicker answer?** Post this link in [#review-requests]({DISCORD_INVITE}) on our Discord "
        "with one line on what you need."
    )


# GitHub's author_association values that mean "member of the repository's organisation".
ORG_MEMBER_ASSOCIATIONS = frozenset({"OWNER", "MEMBER"})


_FENCE = re.compile(r"```.*?(```|$)", re.DOTALL)


def instruction_text(text: str) -> str:
    """The part of a comment that is the request itself, not material pasted with it.

    People paste specs, logs and code under "@elixpoo update the description with this". Only the
    paragraph that mentions @elixpoo (plus the next one, when the mention stands alone) is the
    instruction; code blocks, quotes and everything below are material for the description.
    """
    text = _FENCE.sub(" ", text or "")
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
    paragraphs = ["\n".join(line for line in p.splitlines() if not line.lstrip().startswith(">")) for p in paragraphs]
    paragraphs = [p for p in paragraphs if p.strip()]
    if not paragraphs:
        return ""
    at = next((i for i, p in enumerate(paragraphs) if re.search(r"@elixpoo\b", p, re.IGNORECASE)), 0)
    picked = paragraphs[at]
    if len(re.sub(r"@elixpoo\b", "", picked, flags=re.IGNORECASE).split()) < 3 and at + 1 < len(paragraphs):
        picked += "\n" + paragraphs[at + 1]
    return picked


def is_coding_request_text(text: str) -> bool:
    text = instruction_text(text)
    if _CODE_CHANGE.search(text):
        return True
    return bool(_SOLVE.search(text)) and not _METADATA.search(text)


def is_org_member_association(association: str | None) -> bool:
    return str(association or "").upper() in ORG_MEMBER_ASSOCIATIONS
