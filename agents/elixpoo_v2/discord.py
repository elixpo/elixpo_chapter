"""Post merged-change summaries to the Elixpo Discord as Lumi.

The webhook URL comes from LUMI_CHANGELOG_WEBHOOK. Nothing is posted when it
is unset, for private repositories, or when the merge was already recorded.
A failed post never fails the merge-memory job, and the URL is never logged.
"""

from __future__ import annotations

import os

import httpx
import structlog

from agents.elixpoo_v2.memory import MergeRecord

log = structlog.get_logger()

COLOUR = 0x0B623C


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
    webhook = os.getenv("LUMI_CHANGELOG_WEBHOOK", "").strip()
    if not webhook or private:
        return False
    owned = client is None
    client = client or httpx.AsyncClient(timeout=20)
    try:
        response = await client.post(webhook, json=changelog_message(record))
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
