"""Central Elixpoo v2 runtime for triage, mentions, reviews, and merge memory."""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import re
from pathlib import Path
from typing import Any

import structlog
import yaml
from lib.elixpoo_policy import guest_reply_text

from agents.elixpoo_v2.boards import BoardConfig, Boards, Placement
from agents.elixpoo_v2.core import (
    MetadataAction,
    authorize_action,
    coding_refusal,
    contains_exact_mention,
    event_key,
    has_any_marker,
    has_marker,
    is_bot_author,
    is_coding_request,
    is_org_member,
    is_own_post,
    public_body,
    require_intent,
    restrict_labels,
    restrict_people,
    review_marker,
    route_comment,
)
from agents.elixpoo_v2.memory import MergeRecord, remember_merge
from agents.elixpoo_v2.model import classify, plan_response, review_pull, safety_check

log = structlog.get_logger()


def _event() -> dict[str, Any]:
    path = os.getenv("GITHUB_EVENT_PATH", "")
    return json.loads(Path(path).read_text()) if path else {}


def _from_fork(event: dict) -> bool:
    """True when the event's pull request comes from a different repository."""
    pull = event.get("pull_request") or {}
    head = ((pull.get("head") or {}).get("repo") or {}).get("full_name")
    base = ((pull.get("base") or {}).get("repo") or {}).get("full_name")
    return bool(head and base and head != base)


def _repository(event: dict) -> str:
    value = str((event.get("repository") or {}).get("full_name") or os.getenv("GITHUB_REPOSITORY", ""))
    if value.count("/") != 1:
        raise ValueError("GitHub repository must be owner/name")
    return value


def _config(root: Path) -> dict:
    data = yaml.safe_load((root / "config/elixpoo_v2.yaml").read_text()) or {}
    if data.get("schema_version") != 2:
        raise ValueError("unsupported Elixpoo v2 configuration")
    return data


def _label_specs(config: dict) -> dict[str, tuple[str, str]]:
    """Colour and description for every label Elixpoo may create."""
    specs = {
        name: ("d4c5f9", "Managed by the central Elixpoo v2 label taxonomy")
        for values in (config.get("labels") or {}).values()
        for name in values
    }
    specs.update(BoardConfig.load(config).label_specs)
    return specs


def _names(subject: dict) -> set[str]:
    return {str(item.get("name") or "") for item in subject.get("labels") or [] if item.get("name")}


async def _ensure_and_apply_labels(
    api,
    owner: str,
    repo: str,
    number: int,
    subject: dict,
    wanted: set[str],
    config: dict,
    remove: frozenset[str] | set[str] = frozenset(),
):
    """Add `wanted` and drop `remove`, creating managed labels that don't exist yet."""
    specs = _label_specs(config)
    current = _names(subject)
    for name in sorted(wanted - current):
        if name in specs:
            color, description = specs[name]
            await api.ensure_label(owner, repo, name, color, description)
    final = (current | wanted) - set(remove)
    if final != current:
        await api.update_issue(owner, repo, number, labels=sorted(final))


TYPE_BOARD = {"bug": "Bugs", "feature": "Feature", "question": "Support"}


async def triage_one(
    api, router, event: dict, config: dict, boards: Boards | None = None, *, may_comment: bool = True
) -> dict:
    """Fill what an issue or pull request is missing: board, priority, status, type and area.

    Values a person already set (a board, a priority label or board Priority, a TYPE label, an
    issue type, an area label) are kept, and an item that has them all costs no model call.
    """
    repository = _repository(event)
    owner, repo = repository.split("/", 1)
    subject = event.get("pull_request") or event.get("issue") or {}
    number = int(subject["number"])
    kind = "pull-request" if event.get("pull_request") else "issue"
    if is_bot_author(subject.get("user")):
        # Rollout, Dependabot and elixpoo's own items need no classification;
        # skipping them here saves a model call per bot pull request.
        return {"status": "skipped", "reason": "bot-authored item", "number": number}
    cfg = BoardConfig.load(config)
    labels = _names(subject)
    node_id = str(subject.get("node_id") or "")
    placement = await boards.placement(node_id) if boards is not None and node_id else Placement()
    board = next(filter(None, (cfg.board_by_number(n) for n in placement.items)), None) or cfg.board_for_label(labels)
    board_priority = next(
        filter(None, (cfg.priority_for_option(item["priority"]) for item in placement.items.values())), None
    )
    priority = cfg.priority_of(labels) or board_priority
    item_type = cfg.type_of(labels)
    has_area = any(name.startswith("area/") for name in labels)
    missing = [name for name, value in (("board", board), ("priority", priority), ("type", item_type)) if not value]
    if not cfg.boards:
        missing = missing or ["labels"]  # no board configuration: classify for area labels only

    result = None
    if missing or not has_area:
        areas = sorted((config.get("labels") or {}).get("area") or [])
        result = await classify(
            router,
            {
                "repository": repository,
                "kind": kind,
                "title": subject.get("title"),
                "body": subject.get("body"),
                "existing_labels": sorted(labels),
            },
            {
                "boards": {b.name: b.about for b in cfg.boards.values()},
                "types": sorted(cfg.types),
                "priorities": list(cfg.priorities),
                "areas": areas,
            },
        )
        item_type = item_type or (result.type if result.type in cfg.types else None)
        board = board or cfg.board_named(result.board) or cfg.board_named(TYPE_BOARD.get(item_type or "", "Dev"))
        priority = priority or (result.priority if result.priority in cfg.priorities else None)
        if priority is None and "medium" in cfg.priorities:
            priority = "medium"

    wanted: set[str] = set()
    if board and not cfg.board_for_label(labels):
        wanted.add(board.label)
    if priority and cfg.priorities[priority]["label"] not in labels:
        wanted.add(cfg.priorities[priority]["label"])
    if item_type and not cfg.type_of(labels):
        wanted.add(cfg.types[item_type]["label"])
    if result is not None and not has_area:
        allowed_areas = set((config.get("labels") or {}).get("area") or [])
        wanted |= {name for name in result.labels[:2] if name in allowed_areas}
    remove = {"needs-triage"} & labels
    if result is not None and result.needs_human and kind == "issue":
        wanted.add("needs-information")
    if wanted - labels or remove:
        await _ensure_and_apply_labels(api, owner, repo, number, subject, wanted, config, remove=remove)

    filled: list[str] = []
    if boards is not None and node_id:
        if kind == "issue" and not placement.issue_type and item_type:
            try:
                await api.update_issue(owner, repo, number, type=cfg.types[item_type]["issue_type"])
                filled.append("issue type")
            except Exception as exc:  # repositories outside the org's issue types refuse it
                log.warning("elixpoo_v2.issue_type_failed", error=str(exc))
        if board is not None:
            current = placement.items.get(board.number)
            item_id = current["id"] if current else await boards.add(board, node_id)
            if not current:
                filled.append(f"board {board.name}")
            if not (current or {}).get("status") and cfg.status.get(kind):
                if await boards.set_option(board, item_id, "Status", cfg.status[kind]):
                    filled.append("status")
            if not (current or {}).get("priority") and priority:
                if await boards.set_option(board, item_id, "Priority", cfg.priorities[priority]["option"]):
                    filled.append("priority")

    commented = False
    # Triage is silent by default: labels and board fields only. It comments once per issue,
    # ever, and only to ask a human for missing information. Pull requests get the review
    # instead, and bot-authored items never get one.
    if may_comment and kind == "issue" and result is not None and result.needs_human and result.human_message:
        comments = await api.get_issue_comments(owner, repo, number)
        key = event_key(repository, "triage", number, "")
        if not has_any_marker(comments, "triage"):
            body = public_body(result.human_message, "triage", key)
            await safety_check(router, body)
            await api.create_issue_comment(owner, repo, number, body)
            commented = True
    return {
        "status": "complete",
        "repository": repository,
        "number": number,
        "model_call": result is not None,
        "board": board.name if board else None,
        "priority": priority,
        "type": item_type,
        "labels_added": sorted(wanted - labels),
        "filled": filled,
        "commented": commented,
    }


async def triage_sweep(
    api, router, config: dict, boards: Boards, *, org: str, repos: list[str], limit: int, dry_run: bool,
    since: str = "",
) -> dict:
    """Triage every open issue and pull request in the organisation that is missing something.

    Items that already have a board, priority and type are skipped without a model call. Old
    items get no "needs information" comment. With dry_run nothing is written: it lists what is
    missing. With `since` (ISO time) only items created since then are looked at: the scheduled
    run that covers fork pull requests, whose own triage run gets no secrets.
    """
    cfg = BoardConfig.load(config)
    if not repos:
        listed = await api.list_org_repositories(org)
        repos = sorted(
            r["name"] for r in listed if not r.get("archived") and not r.get("fork") and not r.get("disabled")
        )
    report: dict[str, Any] = {"triaged": [], "missing": [], "errors": [], "skipped": 0}
    done = 0
    for name in repos:
        page = 1
        while page <= 10:
            batch = (
                await api._request(
                    "GET",
                    f"/repos/{org}/{name}/issues",
                    params={"state": "open", "per_page": 100, "page": page, **({"since": since} if since else {})},
                )
                or []
            )
            for item in batch:
                if since and str(item.get("created_at") or "") < since:
                    continue
                if is_bot_author(item.get("user")):
                    report["skipped"] += 1
                    continue
                labels = _names(item)
                ref = f"{org}/{name}#{item['number']}"
                key = "pull_request" if item.get("pull_request") else "issue"
                if dry_run:
                    placement = await boards.placement(str(item.get("node_id") or ""))
                    gaps = [
                        gap
                        for gap, ok in (
                            ("board", placement.items or cfg.board_for_label(labels)),
                            ("priority", cfg.priority_of(labels)),
                            ("type", cfg.type_of(labels)),
                            ("issue type", key == "pull_request" or placement.issue_type),
                        )
                        if not ok
                    ]
                    if gaps:
                        report["missing"].append(f"{ref}: {', '.join(gaps)}")
                    continue
                if done >= limit:
                    break
                event = {"repository": {"full_name": f"{org}/{name}"}, key: item}
                try:
                    result = await triage_one(api, router, event, config, boards, may_comment=False)
                except Exception as exc:
                    report["errors"].append(f"{ref}: {exc}")
                    continue
                if result.get("model_call") or result.get("filled") or result.get("labels_added"):
                    done += 1
                    report["triaged"].append(
                        f"{ref}: {result.get('board')} / {result.get('priority')} / {result.get('type')}"
                        f" +{','.join(result.get('labels_added') or [])} {','.join(result.get('filled') or [])}"
                    )
            if len(batch) < 100 or (done >= limit and not dry_run):
                break
            page += 1
    report["count"] = len(report["missing"] if dry_run else report["triaged"])
    return report


async def _is_member(api, org: str, login: str, association: str | None) -> bool:
    """True for members of the organisation that owns the repository.

    author_association (OWNER or MEMBER) settles it without an API call. The
    membership API is the fallback; it needs the org "Members: read" permission on
    the token, and any failure counts as "not a member".
    """
    if not login:
        return False
    if is_org_member(association):
        return True
    try:
        await api._request("GET", f"/orgs/{org}/members/{login}")
        return True
    except Exception:
        return False


def _actor_association(event: dict, subject: dict, actor: str) -> str:
    source = event.get("comment") or event.get("review")
    if source:
        return str(source.get("author_association") or "")
    author = str((subject.get("user") or {}).get("login") or "")
    # A mention in an issue or PR body belongs to its author; an edit by someone
    # else is checked through the membership API instead.
    return str(subject.get("author_association") or "") if author.casefold() == actor.casefold() else ""


def _mention_subject(event: dict) -> tuple[str, dict, str, int]:
    if event.get("comment"):
        subject = event.get("issue") or event.get("pull_request") or {}
        scope = route_comment(subject) if event.get("issue") else "pull_request"
        return scope, subject, str(event["comment"].get("body") or ""), int(subject["number"])
    if event.get("review"):
        pull = event["pull_request"]
        return "pull_request", pull, str(event["review"].get("body") or ""), int(pull["number"])
    if event.get("pull_request"):
        pull = event["pull_request"]
        return "pull_request", pull, f"{pull.get('title', '')}\n\n{pull.get('body', '')}", int(pull["number"])
    issue = event["issue"]
    return "issue", issue, f"{issue.get('title', '')}\n\n{issue.get('body', '')}", int(issue["number"])


def _mention_reply(action: MetadataAction, done: list[str], failed: list[str] | None = None) -> str:
    """The posted reply. For changes it is built from what was actually applied, so it never claims a
    change the model described but did not make, and it says plainly what GitHub refused."""
    failed = failed or []
    if action.preview_only or not (done or failed):
        if action.kind not in {"answer", "summarize", "refuse"}:
            return (
                "I couldn't work out a specific change from that request. Say what to change: title, "
                "description, labels, assignees, reviewers, board, priority, milestone, state and so on."
            )
        return action.response
    parts = []
    if done:
        text = done[0] if len(done) == 1 else ", ".join(done[:-1]) + " and " + done[-1]
        parts.append(text[0].upper() + text[1:] + ".")
    if failed:
        parts.append("Couldn't do everything:\n" + "\n".join(f"- {item}" for item in failed))
    return "\n\n".join(parts)


def _why(exc: Exception) -> str:
    """GitHub's own reason for a refused call, short enough for a reply."""
    response = getattr(exc, "response", None)
    if response is not None:
        try:
            data = response.json()
            message = str(data.get("message") or "")
            errors = "; ".join(str(e.get("message") or e.get("code") or "") for e in data.get("errors") or [])
            return (f"{message} ({errors})" if errors else message)[:200] or f"HTTP {response.status_code}"
        except Exception:
            return f"HTTP {response.status_code}"
    return str(exc)[:200]


async def _repo_labels(api, owner: str, repo: str) -> set[str]:
    names: set[str] = set()
    for page in range(1, 4):
        batch = await api._request("GET", f"/repos/{owner}/{repo}/labels", params={"per_page": 100, "page": page})
        if not isinstance(batch, list):
            break
        names |= {str(item.get("name") or "") for item in batch if isinstance(item, dict) and item.get("name")}
        if len(batch) < 100:
            break
    return names


async def mention_one(api, router, event: dict, config: dict, project=None) -> dict:
    repository = _repository(event)
    owner, repo = repository.split("/", 1)
    scope, subject, request, number = _mention_subject(event)
    # elixpoo posts with a personal token, so its own comments start this
    # workflow again. Never answer them, or it replies to itself in a loop.
    if is_own_post(request):
        return {"status": "ignored", "reason": "own post"}
    if not contains_exact_mention(request):
        return {"status": "ignored", "reason": "no exact @elixpoo mention"}
    actor = str((event.get("sender") or {}).get("login") or os.getenv("GITHUB_ACTOR", ""))
    # Only Elixpo organisation members can direct elixpoo. Anyone else gets one
    # fixed, polite pointer per thread, with no model call.
    if not await _is_member(api, owner, actor, _actor_association(event, subject, actor)):
        comments_read = await api.get_issue_comments(owner, repo, number)
        guest_key = event_key(repository, "mention-guest", number, actor.casefold())
        if has_marker(comments_read, "mention-guest", guest_key):
            return {"status": "ignored", "reason": "not an organisation member; already pointed", "actor": actor}
        posted = await api.create_issue_comment(
            owner, repo, number, public_body(guest_reply_text(actor), "mention-guest", guest_key)
        )
        return {"status": "guest", "actor": actor, "url": (posted or {}).get("html_url", "")}
    author = str((subject.get("user") or {}).get("login") or "")
    # A mention in an issue or PR title/body must come from an org member too;
    # otherwise a member editing an outsider's item would run the outsider's text.
    if not (event.get("comment") or event.get("review")) and author.casefold() != actor.casefold():
        if not await _is_member(api, owner, author, str(subject.get("author_association") or "")):
            return {"status": "ignored", "reason": "issue or PR author is not an organisation member", "author": author}
    comments = await api.get_issue_comments(owner, repo, number)
    delivery = str(
        os.getenv("GITHUB_DELIVERY", "")
        or (event.get("comment") or event.get("review") or subject).get("id")
        or subject.get("updated_at")
        or ""
    )
    key = event_key(repository, "mention", number, delivery)
    if has_marker(comments, "mention", key):
        return {"status": "duplicate", "key": key}
    maintainers = {str(name) for name in config.get("maintainers") or []}
    cfg = BoardConfig.load(config)
    known_labels = await _repo_labels(api, owner, repo) | set(_label_specs(config))
    if is_coding_request(request):
        action = coding_refusal()
    else:
        action = await plan_response(
            router,
            {
                "repository": repository,
                "scope": scope,
                "actor": actor,
                "author": author,
                "maintainers": sorted(maintainers),
                "request": request,
                "subject": {
                    "title": subject.get("title"),
                    "body": subject.get("body"),
                    "state": subject.get("state"),
                    "labels": sorted(_names(subject)),
                    "assignees": [a.get("login") for a in subject.get("assignees") or []],
                    "milestone": (subject.get("milestone") or {}).get("title"),
                },
                "existing_labels": sorted(known_labels)[:200],
                "recent_comments": [
                    {"author": (item.get("user") or {}).get("login"), "body": item.get("body")}
                    for item in comments[-12:]
                ],
                "options": {
                    "boards": list(cfg.boards),
                    "priorities": list(cfg.priorities),
                    "issue_types": sorted({spec["issue_type"] for spec in cfg.types.values()}),
                },
            },
        )
    if action.kind == "review":
        if scope != "pull_request":
            action = action.model_copy(
                update={"kind": "answer", "response": "I can review pull requests; this is an issue."}
            )
        else:
            pull = await api.get_pull(owner, repo, number)
            return await review_one(api, router, {**event, "pull_request": pull}, key=key)
    action, dropped = restrict_labels(action, known=known_labels)
    action, unasked = require_intent(action, request)
    if dropped or unasked:
        log.warning("elixpoo_v2.dropped", mode="mention", dropped=dropped, unasked=unasked)
    action = restrict_people(action, maintainers=maintainers, author=author, request=request, actor=actor)
    action = authorize_action(action, member=True)
    applied: list[str] = []
    done: list[str] = []
    failed: list[str] = []

    async def attempt(name: str, words: str, change) -> None:
        """Run one change; record it as done (its own words if it returns a string) or as failed."""
        try:
            outcome = await change()
        except Exception as exc:
            log.warning("elixpoo_v2.change_failed", change=name, error=str(exc))
            failed.append(f"{words}: {_why(exc)}")
            return
        if outcome is False:
            return
        applied.append(name)
        done.append(outcome if isinstance(outcome, str) else words)

    pull_scope = scope == "pull_request"
    issue_scope = not pull_scope
    transferred: dict | None = None
    if not action.preview_only:
        # New public text is checked before anything is written, not only the reply afterwards.
        new_text = "\n\n".join(
            part for part in (action.title, action.body, *(f"{i.title}\n{i.body}" for i in action.new_issues)) if part
        )
        if new_text:
            await safety_check(router, new_text)
        if action.title and action.title.strip() != str(subject.get("title") or "").strip():
            await api.update_issue(owner, repo, number, title=action.title)
            applied.append("title")
            done.append("updated the title")
        if action.body and action.body.strip() != str(subject.get("body") or "").strip():
            await api.update_issue(owner, repo, number, body=action.body)
            applied.append("body")
            done.append("rewrote the description")

        # Labels, including the board and priority labels that follow a board or priority change.
        add, remove = set(action.add_labels), set(action.remove_labels)
        board = cfg.board_named(action.board or "")
        if board:
            add.add(board.label)
            remove |= {b.label for b in cfg.boards.values() if b is not board}
        priority = (action.priority or "").casefold() or None
        if priority and priority not in cfg.priorities:
            failed.append(f"priority {action.priority}: use one of {', '.join(cfg.priorities)}")
            priority = None
        if priority:
            add.add(cfg.priorities[priority]["label"])
            remove |= {spec["label"] for value, spec in cfg.priorities.items() if value != priority}
            remove |= {name for name in _names(subject) if name.startswith("priority/")}
        if add or remove:
            current = _names(subject)
            wanted = (current | add) - remove
            if wanted != current:
                await _ensure_and_apply_labels(api, owner, repo, number, {**subject, "labels": []}, wanted, config)
                applied.append("labels")
                done.append("updated the labels")

        if action.assignees:

            async def assign():
                result = await api._request(
                    "POST",
                    f"/repos/{owner}/{repo}/issues/{number}/assignees",
                    json={"assignees": list(action.assignees)},
                )
                got = (
                    {a.get("login", "").casefold() for a in (result or {}).get("assignees") or []}
                    if isinstance(result, dict)
                    else {n.casefold() for n in action.assignees}
                )
                skipped = [n for n in action.assignees if n.casefold() not in got]
                if skipped:
                    failed.append(
                        "assign "
                        + ", ".join(f"@{n}" for n in skipped)
                        + ": GitHub only assigns people with access to the repository or who took part in the thread"
                    )
                kept = [n for n in action.assignees if n.casefold() in got]
                return ("assigned " + ", ".join(f"@{n}" for n in kept)) if kept else False

            await attempt("assignees", "assign", assign)
        if action.remove_assignees:
            await attempt(
                "unassign",
                "unassigned " + ", ".join(f"@{n}" for n in action.remove_assignees),
                lambda: api._request(
                    "DELETE",
                    f"/repos/{owner}/{repo}/issues/{number}/assignees",
                    json={"assignees": list(action.remove_assignees)},
                ),
            )
        if action.reviewers and pull_scope:
            await attempt(
                "reviewers",
                "requested a review from " + ", ".join(f"@{n}" for n in action.reviewers),
                lambda: api.request_reviewers(owner, repo, number, list(action.reviewers)),
            )
        if action.remove_reviewers and pull_scope:
            await attempt(
                "unreview",
                "removed the review request for " + ", ".join(f"@{n}" for n in action.remove_reviewers),
                lambda: api._request(
                    "DELETE",
                    f"/repos/{owner}/{repo}/pulls/{number}/requested_reviewers",
                    json={"reviewers": list(action.remove_reviewers)},
                ),
            )

        if action.milestone:

            async def milestone():
                if action.milestone.strip().casefold() in {"none", "clear", "remove"}:
                    await api.update_issue(owner, repo, number, milestone=None)
                    return "removed the milestone"
                listed = (
                    await api._request(
                        "GET", f"/repos/{owner}/{repo}/milestones", params={"state": "all", "per_page": 100}
                    )
                    or []
                )
                found = next((m for m in listed if str(m.get("title")).casefold() == action.milestone.casefold()), None)
                if not found:
                    raise ValueError(f'there is no milestone called "{action.milestone}"')
                await api.update_issue(owner, repo, number, milestone=found["number"])
                return f"set the milestone to {found['title']}"

            await attempt("milestone", "set the milestone", milestone)

        if action.issue_type and issue_scope:
            types = {spec["issue_type"].casefold(): spec["issue_type"] for spec in cfg.types.values()}
            chosen = types.get(action.issue_type.casefold())
            if chosen:
                await attempt(
                    "issue_type",
                    f"set the type to {chosen}",
                    lambda: api.update_issue(owner, repo, number, type=chosen),
                )
            else:
                failed.append(f"type {action.issue_type}: use one of {', '.join(sorted(types.values()))}")

        if (board or action.status or priority) and project is not None:

            async def place():
                node_id = str(subject.get("node_id") or "")
                where = await project.placement(node_id)
                target = board or next(filter(None, (cfg.board_by_number(n) for n in where.items)), None)
                if target is None:
                    raise ValueError("it isn't on a board yet; say which one: " + ", ".join(cfg.boards))
                words = []
                for number_, item in where.items.items():
                    if board is not None and number_ != target.number:  # an explicit move leaves the old board
                        await project.remove(cfg.board_by_number(number_), item["id"])
                item_id = (
                    where.items[target.number]["id"]
                    if target.number in where.items
                    else await project.add(target, node_id)
                )
                if target.number not in where.items:
                    words.append(f"moved it to the {target.name} board")
                if action.status:
                    if not await project.set_option(target, item_id, "Status", action.status):
                        raise ValueError(f'the {target.name} board has no status "{action.status}"')
                    words.append(f"set the status to {action.status}")
                if priority:
                    await project.set_option(target, item_id, "Priority", cfg.priorities[priority]["option"])
                    words.append(f"set the priority to {cfg.priorities[priority]['option']}")
                return " and ".join(words) or False

            await attempt("board", "update the board", place)

        if action.parent and issue_scope:
            await attempt(
                "parent",
                f"made it a sub-issue of #{action.parent}",
                lambda: api._request(
                    "POST",
                    f"/repos/{owner}/{repo}/issues/{action.parent}/sub_issues",
                    json={"sub_issue_id": int(subject.get("id") or 0)},
                ),
            )
        for child in action.sub_issues if issue_scope else ():

            async def add_child(child=child):
                issue = await api.get_issue(owner, repo, child)
                await api._request(
                    "POST", f"/repos/{owner}/{repo}/issues/{number}/sub_issues", json={"sub_issue_id": int(issue["id"])}
                )

            await attempt("sub_issues", f"added #{child} as a sub-issue", add_child)

        for new in action.new_issues:

            async def open_issue(new=new):
                labels = [name for name in new.labels if name in known_labels]
                body = f"{new.body.strip()}\n\nOpened from #{number} at @{actor}'s request.".strip()
                made = await api.create_issue(owner, repo, new.title, body, labels=labels)
                return f"opened #{made.get('number')} ({new.title})"

            await attempt("new_issue", f'open "{new.title}"', open_issue)

        if pull_scope and (
            action.draft is not None or action.update_branch or action.rerun_checks or action.merge_method
        ):
            pull = await api.get_pull(owner, repo, number)
            if action.draft is not None and bool(pull.get("draft")) != action.draft:
                mutation = "convertPullRequestToDraft" if action.draft else "markPullRequestReadyForReview"
                await attempt(
                    "draft",
                    "converted it to a draft" if action.draft else "marked it ready for review",
                    lambda: api.graphql(
                        f"mutation($id:ID!){{{mutation}(input:{{pullRequestId:$id}}){{clientMutationId}}}}",
                        {"id": pull["node_id"]},
                    ),
                )
            if action.update_branch:
                await attempt(
                    "update_branch",
                    "updated the branch from its base",
                    lambda: api._request("PUT", f"/repos/{owner}/{repo}/pulls/{number}/update-branch", json={}),
                )
            if action.rerun_checks:

                async def rerun():
                    sha = str((pull.get("head") or {}).get("sha") or "")
                    runs = (
                        await api._request(
                            "GET", f"/repos/{owner}/{repo}/actions/runs", params={"head_sha": sha, "per_page": 50}
                        )
                        or {}
                    )
                    failing = [
                        r
                        for r in runs.get("workflow_runs") or []
                        if r.get("conclusion") in {"failure", "cancelled", "timed_out", "startup_failure"}
                    ]
                    for run in failing:
                        await api._request("POST", f"/repos/{owner}/{repo}/actions/runs/{run['id']}/rerun-failed-jobs")
                    return (
                        f"re-ran {len(failing)} failed workflow run{'s' if len(failing) != 1 else ''}"
                        if failing
                        else "found no failed checks to re-run"
                    )

                await attempt("rerun_checks", "re-run the failed checks", rerun)
            if action.merge_method:

                async def merge():
                    state = str(pull.get("mergeable_state") or "unknown")
                    if pull.get("draft"):
                        raise ValueError("it's a draft; mark it ready for review first")
                    if state not in {"clean", "has_hooks", "unstable"}:
                        reasons = {
                            "blocked": "a required review or check is missing",
                            "behind": "the branch is behind its base",
                            "dirty": "it has merge conflicts",
                            "unknown": "GitHub is still checking it; ask again in a minute",
                        }
                        raise ValueError(f"GitHub won't merge it yet: {reasons.get(state, state)}")
                    await api._request(
                        "PUT", f"/repos/{owner}/{repo}/pulls/{number}/merge", json={"merge_method": action.merge_method}
                    )
                    return f"merged it ({action.merge_method})"

                await attempt("merge", "merge it", merge)

        if action.state and action.state != subject.get("state"):
            fields: dict[str, Any] = {"state": action.state}
            if action.state == "closed" and issue_scope:
                fields["state_reason"] = action.state_reason or "completed"
            words = (
                "reopened it"
                if action.state == "open"
                else (
                    "closed it"
                    + (
                        {"not_planned": " as not planned", "duplicate": " as a duplicate"}.get(
                            action.state_reason or "", ""
                        )
                        if issue_scope
                        else ""
                    )
                )
            )
            await attempt("state", words, lambda: api.update_issue(owner, repo, number, **fields))
        if action.lock:
            if action.lock == "lock":
                payload = {"lock_reason": action.lock_reason} if action.lock_reason else {}
                await attempt(
                    "lock",
                    "locked the conversation",
                    lambda: api._request("PUT", f"/repos/{owner}/{repo}/issues/{number}/lock", json=payload),
                )
            else:
                await attempt(
                    "lock",
                    "unlocked the conversation",
                    lambda: api._request("DELETE", f"/repos/{owner}/{repo}/issues/{number}/lock"),
                )
        if action.transfer_to and issue_scope:

            async def transfer():
                nonlocal transferred
                name = action.transfer_to.split("/")[-1]
                target = await api.get_repo(owner, name)
                data = await api.graphql(
                    "mutation($i:ID!,$r:ID!){transferIssue(input:{issueId:$i,repositoryId:$r}){issue{number url "
                    "repository{name}}}}",
                    {"i": subject["node_id"], "r": target["node_id"]},
                )
                transferred = ((data.get("transferIssue") or {}).get("issue")) or {}
                return f"moved it to {owner}/{transferred.get('repository', {}).get('name', name)}"

            await attempt("transfer", f"move it to {action.transfer_to}", transfer)

    response = _mention_reply(action, done, failed)
    body = public_body(response, "mention", key)
    await safety_check(router, body)
    reply_repo, reply_number = repo, number
    if transferred and transferred.get("number"):
        reply_repo = str((transferred.get("repository") or {}).get("name") or repo)
        reply_number = int(transferred["number"])
    posted = await api.create_issue_comment(owner, reply_repo, reply_number, body)
    return {
        "status": "complete",
        "action": action.kind,
        "applied": applied,
        "failed": failed,
        "url": (posted or {}).get("html_url", ""),
    }


async def _repo_guidance(api, owner: str, repo: str, ref: str) -> dict[str, str]:
    guidance: dict[str, str] = {}
    for path in ("AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md"):
        try:
            item = await api.get_repo_contents(owner, repo, path, ref=ref)
        except Exception as exc:
            if getattr(getattr(exc, "response", None), "status_code", None) == 404:
                continue
            raise
        if isinstance(item, dict) and item.get("content"):
            guidance[path] = base64.b64decode(str(item["content"]).replace("\n", "")).decode(errors="replace")[:6000]
    return guidance


async def review_one(api, router, event: dict, *, key: str) -> dict:
    """A detailed review, run only when an organisation member asks @elixpoo for one."""
    repository = _repository(event)
    owner, repo = repository.split("/", 1)
    pull = event.get("pull_request") or {}
    number = int(pull["number"])
    head_sha = str((pull.get("head") or {}).get("sha") or "")
    reviews = await api.get_pull_reviews(owner, repo, number)
    if has_marker(reviews, "mention", key):
        return {"status": "duplicate", "head_sha": head_sha}
    files = await api.get_pull_files(owner, repo, number)
    diff = await api.get_pull_diff(owner, repo, number)
    commits = await api._request("GET", f"/repos/{owner}/{repo}/pulls/{number}/commits", params={"per_page": 100})
    base_ref = str((pull.get("base") or {}).get("ref") or "main")
    guidance = await _repo_guidance(api, owner, repo, base_ref)
    linked = [token for token in (pull.get("body") or "").split() if token.startswith("#") and token[1:].isdigit()]
    linked_issues = []
    for token in linked[:5]:
        try:
            issue = await api.get_issue(owner, repo, int(token[1:]))
        except Exception as exc:
            if getattr(getattr(exc, "response", None), "status_code", None) == 404:
                continue
            raise
        linked_issues.append(
            {
                "number": issue.get("number"),
                "title": issue.get("title"),
                "body": issue.get("body"),
                "labels": [label.get("name") for label in issue.get("labels") or []],
            }
        )
    result = await review_pull(
        router,
        {
            "repository": repository,
            "pull": {
                "title": pull.get("title"),
                "body": pull.get("body"),
                "author": (pull.get("user") or {}).get("login"),
                "head_sha": head_sha,
                "from_fork": ((pull.get("head") or {}).get("repo") or {}).get("fork", False),
            },
            "changed_files": [
                {"filename": item.get("filename"), "status": item.get("status"), "changes": item.get("changes")}
                for item in files
            ],
            "commits": [
                {"sha": item.get("sha"), "message": ((item.get("commit") or {}).get("message"))} for item in commits
            ],
            "linked_issues": linked_issues,
            "repository_instructions": guidance,
            "diff": diff[:50_000],
        },
    )
    changed_paths = {str(item.get("filename") or "") for item in files}
    result = result.model_copy(
        update={"findings": tuple(item for item in result.findings if item.path in changed_paths)}
    )
    lines = [result.summary]
    for heading, severity in (("Blocking findings", "blocking"), ("Suggestions", "suggestion")):
        findings = [item for item in result.findings if item.severity == severity]
        if findings:
            lines.extend(
                [f"\n**{heading}**"]
                + [
                    f"- `{item.path}:{item.line}` — **{item.title}**: {item.evidence} {item.recommendation}"
                    for item in findings
                ]
            )
    if not result.findings:
        lines.append("\nNo blocking problems or suggestions found in the changed lines.")
    body = "\n".join(lines) + f"\n\n{review_marker(head_sha)}"
    body = public_body(body, "mention", key)
    await safety_check(router, body)
    posted = await api.create_pull_review(owner, repo, number, body, "COMMENT")
    return {
        "status": "complete",
        "head_sha": head_sha,
        "findings": len(result.findings),
        "url": posted.get("html_url", ""),
    }


def merge_summary(pull: dict) -> str:
    """Deterministic merge summary: the title plus the first paragraph of the body.

    Merge memory runs on every merged pull request, so it does not spend a model call.
    """
    title = " ".join(str(pull.get("title") or "").split())
    body = re.sub(r"<!--.*?-->", "", str(pull.get("body") or ""), flags=re.S)
    first = next((part for part in re.split(r"\n\s*\n", body) if part.strip()), "")
    first = " ".join(first.split())
    text = f"{title}. {first}" if first else title
    return text[:600]


async def merge_memory_one(api, gist_api, router, event: dict, gist_id: str) -> dict:
    from lib.github.gists import RevisionedGist

    pull = event.get("pull_request") or {}
    if not pull.get("merged"):
        return {"status": "ignored", "reason": "pull request was not merged"}
    repository = _repository(event)
    owner, repo = repository.split("/", 1)
    number = int(pull["number"])
    files = await api.get_pull_files(owner, repo, number)
    labels = tuple(sorted(str(item.get("name") or "") for item in pull.get("labels") or [] if item.get("name")))
    changed_areas = tuple(
        sorted({str(item.get("filename") or "").split("/", 1)[0] for item in files if item.get("filename")})
    )
    summary = merge_summary(pull)
    text = f"{pull.get('title', '')}\n{pull.get('body', '')}\n{' '.join(labels)}".casefold()
    record = MergeRecord(
        idempotency_key=f"{repository}#{number}:{pull.get('merge_commit_sha')}",
        repository=repository,
        pull_number=number,
        pull_url=str(pull.get("html_url") or ""),
        merge_commit_sha=str(pull.get("merge_commit_sha") or ""),
        title=str(pull.get("title") or "")[:300],
        author=str((pull.get("user") or {}).get("login") or ""),
        merger=str((pull.get("merged_by") or {}).get("login") or ""),
        merged_at=str(pull.get("merged_at") or ""),
        labels=labels,
        changed_areas=changed_areas,
        summary=summary,
        breaking="breaking" in text,
        migration="migration" in text or "migrate" in text,
        release="release" in text,
        documentation=any(area in {"docs", "documentation"} for area in changed_areas),
        follow_up="follow-up" in text or "follow up" in text,
    )
    changed = await remember_merge(RevisionedGist(gist_api, gist_id), record)
    announced = False
    if changed:
        from agents.elixpoo_v2.discord import announce_merge

        private = bool((event.get("repository") or {}).get("private", True))
        announced = await announce_merge(record, private=private)
    return {
        "status": "complete",
        "changed": changed,
        "announced": announced,
        "idempotency_key": record.idempotency_key,
    }


def _since(hours: str) -> str:
    """ISO time `hours` ago (GitHub's format), or "" for no limit."""
    if not hours.strip():
        return ""
    from datetime import UTC, datetime, timedelta

    return (datetime.now(UTC) - timedelta(hours=float(hours))).strftime("%Y-%m-%dT%H:%M:%SZ")


async def _run(mode: str) -> int:
    from lib.config import settings
    from lib.github.api import GitHubAPI
    from rtk import Budget, Router

    if mode == "review":
        # Reviews run only when an organisation member asks @elixpoo (mention mode).
        # Old per-repository review callers still start this mode; it does nothing.
        print(json.dumps({"status": "skipped", "reason": "reviews run on request through @elixpoo"}))
        return 0
    event = _event()
    config = _config(settings.root)
    token = settings.github.token
    # Merge memory is fully deterministic, so it needs no Pollinations key.
    needs_model = mode != "merge-memory"
    if not token or (needs_model and not settings.pollinations.api_key):
        if _from_fork(event):
            # GitHub gives runs started by a fork pull request no secrets, so
            # there is nothing Elixpoo can do here; skip instead of failing.
            log.info("elixpoo_v2.skipped_fork_without_credentials", mode=mode)
            print(json.dumps({"status": "skipped", "reason": "fork pull request without credentials"}))
            return 0
        log.error("elixpoo_v2.missing_credentials", mode=mode)
        return 1
    api = GitHubAPI.from_token(token)
    project_api = None
    gist_api = None
    # A sweep triages many items in one run; give it room for about 4k tokens each.
    limit = 4_000 * int(os.getenv("SWEEP_LIMIT", "50") or 50) if mode == "triage-sweep" else 20_000
    router = Router.from_settings(f"elixpoo-v2-{mode}", budget=Budget(mode, limit=limit, kill_multiple=1.25))
    try:
        project = None
        if mode in {"triage", "mention", "triage-sweep"}:
            # Board membership and fields are written with the Project token; labels, issue types
            # and everything else with the agentic token.
            if settings.project.token:
                project_api = GitHubAPI.from_token(settings.project.token)
                project = Boards(project_api, BoardConfig.load(config))
            elif mode != "mention":
                raise ValueError(f"{mode} requires ELIXPOO_GITHUB_PROJECT_TOKEN")
        if mode == "triage":
            result = await triage_one(api, router, event, config, project)
        elif mode == "triage-sweep":
            repos = [name.strip() for name in os.getenv("SWEEP_REPOS", "").split(",") if name.strip()]
            result = await triage_sweep(
                api,
                router,
                config,
                project,
                org=os.getenv("SWEEP_ORG", "elixpo"),
                repos=repos,
                limit=int(os.getenv("SWEEP_LIMIT", "50") or 50),
                dry_run=os.getenv("DRY_RUN", "true") != "false",
                since=_since(os.getenv("SWEEP_SINCE_HOURS", "")),
            )
        elif mode == "mention":
            result = await mention_one(api, router, event, config, project)
        else:
            if not settings.followups.gist_id:
                raise ValueError("ELIXPOO_FOLLOWUP_GIST_ID is required")
            if not settings.followups.gist_token:
                raise ValueError("ELIXPOO_GIST_AGENTIC_TOKEN is required")
            gist_api = GitHubAPI.from_token(settings.followups.gist_token)
            result = await merge_memory_one(api, gist_api, router, event, settings.followups.gist_id)
    except Exception as exc:
        log.error("elixpoo_v2.failed", mode=mode, error=str(exc), spent=router.budget.spent)
        return 1
    finally:
        await api.close()
        if project_api is not None:
            await project_api.close()
        if gist_api is not None:
            await gist_api.close()
        await router.aclose()
    print(json.dumps(result, indent=2, sort_keys=True))
    if os.getenv("ELIXPOO_RESULT_FILE"):
        Path(os.environ["ELIXPOO_RESULT_FILE"]).write_text(json.dumps(result))
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(description="Run one Elixpoo v2 project-management operation")
    parser.add_argument("mode", choices=("triage", "triage-sweep", "mention", "review", "merge-memory"))
    args = parser.parse_args()
    raise SystemExit(asyncio.run(_run(args.mode)))


if __name__ == "__main__":
    main()
