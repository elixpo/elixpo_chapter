from __future__ import annotations

import json

import httpx
from agents.elixpoo_v2.discord import announce_merge, changelog_message
from agents.elixpoo_v2.memory import MergeRecord

HOOK = "https://discord.example/api/webhooks/1/token"


def _record(**update) -> MergeRecord:
    data = dict(
        idempotency_key="elixpo/repo#7:abc",
        repository="elixpo/repo",
        pull_number=7,
        pull_url="https://github.com/elixpo/repo/pull/7",
        merge_commit_sha="abc",
        title="Fix metadata",
        author="author",
        merger="maintainer",
        merged_at="2026-12-15T00:00:00Z",
        summary="Updates repository metadata.",
    )
    data.update(update)
    return MergeRecord(**data)


def _client(seen: list, status: int = 204, requests: list | None = None) -> httpx.AsyncClient:
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content))
        if requests is not None:
            requests.append(request)
        return httpx.Response(status)

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def test_message_links_the_pull_request_and_pings_nobody() -> None:
    message = changelog_message(_record(release=True))
    embed = message["embeds"][0]
    # No name override: Lumi posts as herself.
    assert "username" not in message
    assert message["allowed_mentions"] == {"parse": []}
    assert embed["url"] == "https://github.com/elixpo/repo/pull/7"
    assert embed["title"] == "#7 Fix metadata"
    assert embed["footer"]["text"] == "by @author · merged by @maintainer · release"


async def test_posts_public_merges(monkeypatch) -> None:
    monkeypatch.delenv("DISCORD_BOT_TOKEN", raising=False)
    monkeypatch.setenv("LUMI_CHANGELOG_WEBHOOK", HOOK)
    seen: list = []
    async with _client(seen) as client:
        assert await announce_merge(_record(), private=False, client=client)
    assert seen[0]["embeds"][0]["description"] == "Updates repository metadata."


async def test_lumi_posts_herself_when_the_bot_token_is_set(monkeypatch) -> None:
    from agents.elixpoo_v2.discord import PR_UPDATES

    monkeypatch.setenv("DISCORD_BOT_TOKEN", "bot")
    monkeypatch.setenv("LUMI_CHANGELOG_WEBHOOK", HOOK)  # ignored once the bot can post
    seen: list = []
    requests: list = []
    async with _client(seen, 200, requests) as client:
        assert await announce_merge(_record(), private=False, client=client)
    assert str(requests[0].url) == f"https://discord.com/api/v10/channels/{PR_UPDATES}/messages"
    assert requests[0].headers["Authorization"] == "Bot bot"


async def test_skips_private_repositories_and_missing_webhook(monkeypatch) -> None:
    monkeypatch.delenv("DISCORD_BOT_TOKEN", raising=False)
    seen: list = []
    monkeypatch.setenv("LUMI_CHANGELOG_WEBHOOK", HOOK)
    async with _client(seen) as client:
        assert not await announce_merge(_record(), private=True, client=client)
    monkeypatch.delenv("LUMI_CHANGELOG_WEBHOOK")
    async with _client(seen) as client:
        assert not await announce_merge(_record(), private=False, client=client)
    assert seen == []


async def test_rejected_post_does_not_raise(monkeypatch) -> None:
    monkeypatch.delenv("DISCORD_BOT_TOKEN", raising=False)
    monkeypatch.setenv("LUMI_CHANGELOG_WEBHOOK", HOOK)
    async with _client([], status=429) as client:
        assert not await announce_merge(_record(), private=False, client=client)
