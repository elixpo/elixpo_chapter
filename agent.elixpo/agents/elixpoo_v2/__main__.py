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
    restrict_people,
    restrict_to_allowlists,
    review_marker,
    route_comment,
    validate_allowlists,
)
from agents.elixpoo_v2.memory import MergeRecord, remember_merge
from agents.elixpoo_v2.model import classify, plan_response, review_pull, safety_check
from agents.elixpoo_v2.project import ProjectRecords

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


def _allowlists(config: dict) -> tuple[set[str], dict[str, set[str]]]:
    labels = {item for values in config["labels"].values() for item in values}
    fields = {name: set(values) for name, values in config["project_fields"].items()}
    return labels, fields


async def _ensure_and_apply_labels(
    api, owner: str, repo: str, number: int, subject: dict, wanted: set[str], config: dict
):
    specs = {
        name: ("d4c5f9", "Managed by the central Elixpoo v2 label taxonomy")
        for values in config["labels"].values()
        for name in values
    }
    for name in sorted(wanted):
        color, description = specs[name]
        await api.ensure_label(owner, repo, name, color, description)
    current = {str(item.get("name") or "") for item in subject.get("labels") or []}
    merged = sorted(current | wanted)
    if set(merged) != current:
        await api.update_issue(owner, repo, number, labels=merged)


async def triage_one(api, router, event: dict, config: dict, project=None) -> dict:
    repository = _repository(event)
    owner, repo = repository.split("/", 1)
    subject = event.get("pull_request") or event.get("issue") or {}
    number = int(subject["number"])
    kind = "pull-request" if event.get("pull_request") else "issue"
    if is_bot_author(subject.get("user")):
        # Rollout, Dependabot and elixpoo's own items need no classification;
        # skipping them here saves a model call per bot pull request.
        return {"status": "skipped", "reason": "bot-authored item", "number": number}
    allowed_labels, fields = _allowlists(config)
    result = await classify(
        router,
        {
            "repository": repository,
            "kind": kind,
            "title": subject.get("title"),
            "body": subject.get("body"),
            "existing_labels": [item.get("name") for item in subject.get("labels") or []],
        },
        sorted(allowed_labels),
        {name: sorted(values) for name, values in fields.items()},
    )
    action = MetadataAction(
        kind="labels",
        response=result.human_message or "This item has been classified.",
        add_labels=result.labels,
        project_fields=result.project_fields,
    )
    action, dropped = restrict_to_allowlists(action, labels=allowed_labels, fields=fields)
    if dropped:
        log.warning("elixpoo_v2.dropped_outside_allowlist", mode="triage", dropped=dropped)
    validate_allowlists(action, labels=allowed_labels, fields=fields)
    await _ensure_and_apply_labels(api, owner, repo, number, subject, set(action.add_labels), config)
    project_result = None
    if project is not None:
        project_result = await project.upsert(
            content_id=str(subject.get("node_id") or ""),
            repository=repository,
            values={"kind": kind, **result.project_fields},
        )
    commented = False
    # Triage is silent by default: labels and Project fields only. It comments
    # once per issue, ever, and only to ask a human for missing information.
    # Pull requests get the review instead, and bot-authored items never get one.
    may_comment = kind == "issue" and not is_bot_author(subject.get("user"))
    if may_comment and result.needs_human and result.human_message:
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
        "labels": list(result.labels),
        "project_fields": result.project_fields,
        "project": project_result,
        "commented": commented,
    }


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


_APPLIED_WORDS = {
    "title": "updated the title",
    "body": "rewrote the description",
    "labels": "updated the labels",
    "assignees": "set the assignees",
    "project": "updated the Project fields",
}


def _mention_reply(action: MetadataAction, applied: list[str]) -> str:
    """The posted reply. For changes it is built from what was actually applied,
    so it never claims a change the model described but did not make."""
    if action.preview_only or not applied:
        if action.kind not in {"answer", "summarize", "refuse"} and not applied:
            return "I couldn't work out a specific change from that request. Say which title, description, " \
                "labels, assignees or reviewers you want."
        return action.response
    done = [_APPLIED_WORDS[name] for name in applied if name in _APPLIED_WORDS]
    if "reviewers" in applied:
        done.append("requested a review from " + ", ".join(f"@{name}" for name in action.reviewers))
    text = done[0] if len(done) == 1 else ", ".join(done[:-1]) + " and " + done[-1]
    return text[0].upper() + text[1:] + "."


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
                "subject": {"title": subject.get("title"), "body": subject.get("body"), "state": subject.get("state")},
                "recent_comments": [
                    {"author": (item.get("user") or {}).get("login"), "body": item.get("body")}
                    for item in comments[-12:]
                ],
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
    allowed_labels, fields = _allowlists(config)
    action, dropped = restrict_to_allowlists(action, labels=allowed_labels, fields=fields)
    if dropped:
        log.warning("elixpoo_v2.dropped_outside_allowlist", mode="mention", dropped=dropped)
    validate_allowlists(action, labels=allowed_labels, fields=fields)
    action = restrict_people(action, maintainers=maintainers, author=author)
    action = authorize_action(action, member=True)
    applied: list[str] = []
    if not action.preview_only:
        # New public text is checked before anything is written, not only the reply afterwards.
        new_text = "\n\n".join(part for part in (action.title, action.body) if part)
        if new_text:
            await safety_check(router, new_text)
        if action.title and action.title.strip() != str(subject.get("title") or "").strip():
            await api.update_issue(owner, repo, number, title=action.title)
            applied.append("title")
        if action.body and action.body.strip() != str(subject.get("body") or "").strip():
            await api.update_issue(owner, repo, number, body=action.body)
            applied.append("body")
        if action.add_labels or action.remove_labels:
            current = {str(item.get("name") or "") for item in subject.get("labels") or []}
            wanted = (current | set(action.add_labels)) - set(action.remove_labels)
            await _ensure_and_apply_labels(api, owner, repo, number, {**subject, "labels": []}, wanted, config)
            applied.append("labels")
        if action.assignees:
            await api.update_issue(owner, repo, number, assignees=list(action.assignees))
            applied.append("assignees")
        if action.reviewers and scope == "pull_request":
            await api.request_reviewers(owner, repo, number, list(action.reviewers))
            applied.append("reviewers")
        if action.project_fields and project is not None:
            await project.upsert(
                content_id=str(subject.get("node_id") or ""),
                repository=repository,
                values=action.project_fields,
            )
            applied.append("project")
    response = _mention_reply(action, applied)
    body = public_body(response, "mention", key)
    await safety_check(router, body)
    posted = await api.create_issue_comment(owner, repo, number, body)
    return {
        "status": "complete",
        "action": action.kind,
        "applied": applied,
        "url": posted.get("html_url", ""),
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
    router = Router.from_settings(f"elixpoo-v2-{mode}", budget=Budget(mode, limit=20_000, kill_multiple=1.25))
    try:
        project = None
        if mode in {"triage", "mention"}:
            if settings.project.token and settings.project.owner and settings.project.number:
                project_api = GitHubAPI.from_token(settings.project.token)
                project = ProjectRecords(project_api, settings.project.owner, settings.project.number)
            elif mode == "triage":
                raise ValueError(
                    "triage requires ELIXPOO_GITHUB_PROJECT_TOKEN, ELIXPO_GITHUB_PROJECT_OWNER, "
                    "and ELIXPO_GITHUB_PROJECT_NUMBER"
                )
        if mode == "triage":
            result = await triage_one(api, router, event, config, project)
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
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(description="Run one Elixpoo v2 project-management operation")
    parser.add_argument("mode", choices=("triage", "mention", "review", "merge-memory"))
    args = parser.parse_args()
    raise SystemExit(asyncio.run(_run(args.mode)))


if __name__ == "__main__":
    main()
