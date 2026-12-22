"""Post merged-change summaries to the Elixpo Discord as Lumi.

Lumi posts herself with DISCORD_BOT_TOKEN in #pr-updates (LUMI_CHANGELOG_CHANNEL
overrides the channel), so the server only ever shows one bot. Callers that have
not switched yet can still pass the old LUMI_CHANGELOG_WEBHOOK. Nothing is posted
for private repositories or when neither is set. A failed post never fails the
merge-memory job, and no token or URL is ever logged.
"""

from __future__ import annotations

import os

import httpx
import structlog

from agents.elixpoo_v2.memory import MergeRecord

log = structlog.get_logger()

COLOUR = 0x0B623C
PR_UPDATES = "1582074561527152831"  # #pr-updates in the Elixpo server
DISCORD_API = "https://discord.com/api/v10"


def changelog_message(record: MergeRecord) -> dict:
    """The Discord payload for one merged pull request."""
    tags = [
        name
        for flag, name in (
            (record.breaking, "breaking"),
            (record.migration, "migration"),
            (record.release, "release"),
            (record.documentation, "docs"),
        )
        if flag
    ]
    footer = f"by @{record.author}"
    if record.merger and record.merger != record.author:
        footer += f" · merged by @{record.merger}"
    if tags:
        footer += " · " + ", ".join(tags)
    return {
        "allowed_mentions": {"parse": []},
        "embeds": [
            {
                "author": {"name": record.repository, "url": f"https://github.com/{record.repository}"},
                "title": f"#{record.pull_number} {record.title}"[:256],
                "url": record.pull_url,
                "description": record.summary[:4096],
                "color": COLOUR,
                "footer": {"text": footer[:2048]},
                "timestamp": record.merged_at or None,
            }
        ],
    }


async def announce_merge(record: MergeRecord, *, private: bool, client: httpx.AsyncClient | None = None) -> bool:
    """Post the record to #pr-updates. Returns True if Discord accepted it."""
    token = os.getenv("DISCORD_BOT_TOKEN", "").strip()
    webhook = os.getenv("LUMI_CHANGELOG_WEBHOOK", "").strip()
    if private or not (token or webhook):
        return False
    if token:
        channel = os.getenv("LUMI_CHANGELOG_CHANNEL", "").strip() or PR_UPDATES
        url, headers = f"{DISCORD_API}/channels/{channel}/messages", {"Authorization": f"Bot {token}"}
    else:
        url, headers = webhook, {}
    owned = client is None
    client = client or httpx.AsyncClient(timeout=20)
    try:
        response = await client.post(url, json=changelog_message(record), headers=headers)
        if response.status_code >= 300:
            log.warning("elixpoo_v2.discord_rejected", status=response.status_code)
            return False
        return True
    except httpx.HTTPError as exc:
        log.warning("elixpoo_v2.discord_failed", error=type(exc).__name__)
        return False
    finally:
        if owned:
            await client.aclose()
