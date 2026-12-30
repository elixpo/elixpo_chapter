from __future__ import annotations

import asyncio

import httpx
from agents.elixpoo_v2.welcome import DISCORD_INVITE, should_welcome, sweep, welcome_body


def _item(
    login: str, number: int = 5, repo: str = "sketch.elixpo", association: str = "CONTRIBUTOR", kind: str = "User"
):
    return {
        "number": number,
        "user": {"login": login, "type": kind},
        "author_association": association,
        "repository_url": f"https://api.github.com/repos/elixpo/{repo}",
    }


class FakeAPI:
    def __init__(self, items, comments=None):
        self.items = items
        self.comments = comments or {}
        self.posted: list[tuple[str, int, str]] = []

    async def _request(self, method, path, params=None):
        if path == "/search/issues":
            return {"items": self.items if params["page"] == 1 else []}
        repo, number = path.split("/")[3], int(path.split("/")[5])
        return self.comments.get((repo, number), [])

    async def create_issue_comment(self, owner, repo, number, body):
        self.posted.append((repo, number, body))
        return {}


def test_welcomes_everyone_except_elixpoo_itself() -> None:
    assert should_welcome(_item("someone"))
    assert should_welcome(_item("Circuit-Overtime", association="MEMBER"))
    assert should_welcome(_item("x", association="OWNER"))
    assert should_welcome(_item("dependabot[bot]", kind="Bot"))
    assert not should_welcome(_item("elixpoo", association="MEMBER"))
    assert not should_welcome(_item("", association="NONE"))


def test_body_has_discord_star_and_portfolio_and_marker() -> None:
    body = welcome_body("crumb.elixpo", "someone", 12)
    assert DISCORD_INVITE in body
    assert "https://github.com/elixpo/crumb.elixpo" in body
    assert "me.elixpo.com" in body
    assert "@someone" in body
    assert "<!-- elixpoo:v2:pr-welcome:crumb.elixpo-12 -->" in body


def test_posts_once_per_pull_request() -> None:
    api = FakeAPI([_item("someone", 5), _item("dependabot[bot]", 6, kind="Bot"), _item("elixpoo", 7)])
    first = asyncio.run(sweep(api))
    assert first["posted"] == ["sketch.elixpo#5", "sketch.elixpo#6"]
    assert first["skipped_own"] == 1
    already = {("sketch.elixpo", n): [{"body": body}] for (_, n, body) in api.posted}
    again = FakeAPI(api.items, already)
    assert asyncio.run(sweep(again))["posted"] == []
    assert again.posted == []


def test_dry_run_and_limit_post_nothing_extra() -> None:
    api = FakeAPI([_item(f"u{i}", i) for i in range(5)])
    result = asyncio.run(sweep(api, dry_run=True, limit=2))
    assert result["posted"] == ["sketch.elixpo#0", "sketch.elixpo#1"]
    assert api.posted == []


class RefusingAPI(FakeAPI):
    async def create_issue_comment(self, owner, repo, number, body):
        if number == 5:
            request = httpx.Request("POST", "https://api.github.com/x")
            raise httpx.HTTPStatusError(
                "no", request=request, response=httpx.Response(403, request=request, text="Forbidden")
            )
        return await super().create_issue_comment(owner, repo, number, body)


def test_a_refused_post_does_not_stop_the_sweep() -> None:
    api = RefusingAPI([_item("someone", 5), _item("other", 6)])
    result = asyncio.run(sweep(api))
    assert result["posted"] == ["sketch.elixpo#6"]
    assert result["failed"][0].startswith("sketch.elixpo#5: 403")


def test_matches_the_instant_welcome_in_the_lumi_worker() -> None:
    # The Worker posts the same comment the moment a PR opens (workers/lumi-discord/src/welcome.ts);
    # both compare against this fixture so the sweep recognises the Worker's comment and never doubles it.
    from pathlib import Path

    fixture = Path(__file__).resolve().parents[1] / "workers/lumi-discord/test/fixtures/pr-welcome.md"
    assert welcome_body("crumb.elixpo", "octocat", 42) == fixture.read_text()
