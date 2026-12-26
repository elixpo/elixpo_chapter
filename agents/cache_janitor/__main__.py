"""CLI for the Cache Janitor squad. No model calls and no public posts."""

from __future__ import annotations

import argparse
import asyncio
import json
from datetime import timedelta

import structlog

from agents.cache_janitor.core import sweep

log = structlog.get_logger()


async def _run(*, dry_run: bool, max_scan: int, max_deletions: int, timeout: float) -> int:
    from lib.config import settings
    from lib.github.api import GitHubAPI
    from lib.github.gists import GistConflictError, RevisionedGist
    from lib.state.store import StateStore

    if not settings.followups.gist_token or not settings.followups.cache_gist_id:
        log.error("cache_janitor.missing_credentials", hint="set ELIXPOO_GIST_AGENTIC_TOKEN and ELIXPOO_CACHE_GIST_ID")
        return 2
    api = GitHubAPI.from_token(settings.followups.gist_token)
    try:
        health = await asyncio.wait_for(
            sweep(
                RevisionedGist(api, settings.followups.cache_gist_id),
                max_scan=max_scan,
                max_deletions=max_deletions,
                dry_run=dry_run,
            ),
            timeout=timeout,
        )
    except GistConflictError as exc:
        log.warning("cache_janitor.conflict", error=str(exc))
        return 75
    finally:
        await api.close()
    StateStore(settings.state_dir).write_state(
        "cache_health.json", health, producer="cache-janitor", ttl=timedelta(days=7)
    )
    print(json.dumps(health, indent=2, sort_keys=True))
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(description="Purge expired or invalid shared-cache entries")
    parser.add_argument("--dry-run", action="store_true", help="report without writing the Gist")
    parser.add_argument("--max-scan", type=int, default=1000, help="most entries to inspect")
    parser.add_argument("--max-deletions", type=int, default=200, help="most entries to delete")
    parser.add_argument("--timeout", type=float, default=120, help="seconds before the sweep is abandoned")
    args = parser.parse_args()
    raise SystemExit(asyncio.run(_run(**vars(args))))


if __name__ == "__main__":
    main()
