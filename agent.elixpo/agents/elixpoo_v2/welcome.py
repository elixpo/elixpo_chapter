"""Post the welcome comment on every open pull request, once per pull request.

The Lumi Worker posts it the moment a pull request opens (an organisation webhook calls
workers/lumi-discord/src/welcome.ts, which renders the same text and marker). This sweep is the
backup: it catches anything the webhook missed and skips pull requests that already have it.

A scheduled sweep instead of a per-repository trigger: pull requests from forks
never receive secrets on `pull_request`, and Elixpo does not use
`pull_request_target`. The sweep reads open public pull requests across the
organisation and posts one comment on each pull request that does not have one yet.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
from typing import Any

import httpx
import structlog
from lib.elixpoo_policy import DISCORD_INVITE

from agents.elixpoo_v2.core import has_marker, public_body

log = structlog.get_logger()

OWNER = "elixpo"
PORTFOLIO_URL = "https://me.elixpo.com"
OPERATION = "pr-welcome"
# Every author gets the welcome, maintainers and bots included, except elixpoo
# itself: it opens rollout pull requests and would only be thanking itself.
SELF = "elixpoo"
MAX_POSTS_PER_RUN = 40


def should_welcome(item: dict[str, Any]) -> bool:
    login = str((item.get("user") or {}).get("login") or "").casefold()
    return bool(login) and login != SELF


def repository_name(item: dict[str, Any]) -> str:
    return str(item.get("repository_url") or "").rstrip("/").rsplit("/", 1)[-1]


def welcome_key(repository: str, number: int) -> str:
    return f"{repository.casefold()}-{number}"


def welcome_body(repository: str, author: str, number: int) -> str:
    text = "\n".join(
        [
            f"👋 Thanks for opening this pull request, @{author}!",
            "",
            f"- **Talk to us on Discord.** Join [#review-requests]({DISCORD_INVITE}) and post this PR's link "
            "with one line on what it does and the issue it closes. That is the fastest way to reach a "
            "mentor, ask a question or check on a review.",
            f"- **Star [{repository}](https://github.com/{OWNER}/{repository})** ⭐ if you haven't yet. "
            "It helps other people find the project.",
            f"- **Show your work in one place.** [me.elixpo.com]({PORTFOLIO_URL}) gives you a "
            "portfolio page that brings together your work across projects.",
            "",
            "Code review itself happens here on GitHub.",
        ]
    )
    return public_body(text, OPERATION, welcome_key(repository, number))


async def open_pull_requests(api, owner: str = OWNER, pages: int = 3) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for page in range(1, pages + 1):
        data = await api._request(
            "GET",
            "/search/issues",
            params={
                "q": f"org:{owner} is:pr is:open is:public archived:false",
                "sort": "created",
                "order": "desc",
                "per_page": 100,
                "page": page,
            },
        )
        batch = (data or {}).get("items") or []
        items.extend(batch)
        if len(batch) < 100:
            break
    return items


async def sweep(api, *, owner: str = OWNER, dry_run: bool = False, limit: int = MAX_POSTS_PER_RUN) -> dict:
    posted: list[str] = []
    failed: list[str] = []
    skipped = 0
    for item in await open_pull_requests(api, owner):
        if len(posted) >= limit:
            break
        if not should_welcome(item):
            skipped += 1
            continue
        repository = repository_name(item)
        number = int(item["number"])
        comments = await api._request(
            "GET", f"/repos/{owner}/{repository}/issues/{number}/comments", params={"per_page": 100}
        )
        if has_marker(comments or [], OPERATION, welcome_key(repository, number)):
            continue
        body = welcome_body(repository, str(item["user"]["login"]), number)
        if not dry_run:
            try:
                await api.create_issue_comment(owner, repository, number, body)
            except httpx.HTTPStatusError as exc:
                # One repository refusing the token must not stop the rest of the sweep.
                reason = f"{exc.response.status_code} {exc.response.text[:200]}"
                log.warning("elixpoo_v2.welcome.post_failed", pull=f"{repository}#{number}", reason=reason)
                failed.append(f"{repository}#{number}: {reason}")
                continue
        posted.append(f"{repository}#{number}")
    return {"dry_run": dry_run, "posted": posted, "failed": failed, "skipped_own": skipped}


async def _main(dry_run: bool) -> int:
    from lib.github.api import GitHubAPI

    token = os.environ.get("ELIXPOO_GITHUB_AGENTIC_TOKEN", "")
    if not token:
        log.error("elixpoo_v2.welcome.missing_token")
        return 1
    api = GitHubAPI.from_token(token)
    try:
        result = await sweep(api, dry_run=dry_run)
    finally:
        await api.close()
    print(json.dumps(result, indent=2))
    # Fail the run only when nothing could be posted, so a broken token is visible.
    return 1 if result["failed"] and not result["posted"] else 0


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true")
    raise SystemExit(asyncio.run(_main(parser.parse_args().dry_run)))


if __name__ == "__main__":
    main()
