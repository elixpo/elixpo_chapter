"""Bounded, deterministic purge of expired or invalid shared-cache entries."""

from __future__ import annotations

import json
from datetime import datetime, timezone

from lib.github.gists import MODEL_CACHE_FILENAME, render_json
from lib.state.gist_memory import ModelCacheEntry


def _time(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _verdict(key: str, item: object, now: datetime) -> str:
    try:
        entry = ModelCacheEntry.model_validate(item)
        created, expires = _time(entry.created_at), _time(entry.expires_at)
    except (ValueError, TypeError):
        return "invalid"
    if not key.startswith(f"{entry.namespace}:") or expires <= created:
        return "invalid"
    return "expired" if expires <= now else "fresh"


async def sweep(
    gist,
    *,
    max_scan: int = 1000,
    max_deletions: int = 200,
    dry_run: bool = False,
    now: datetime | None = None,
) -> dict:
    """Delete at most `max_deletions` expired or invalid entries among the first `max_scan` keys.

    Fresh entries are never touched. A rerun with nothing left to purge writes nothing.
    Unreadable files and unknown schemas raise instead of being reset.
    """
    current = now or datetime.now(timezone.utc)
    snapshot = await gist.snapshot()
    raw = json.loads(snapshot.files.get(MODEL_CACHE_FILENAME, "").strip() or "{}")
    if not isinstance(raw, dict) or raw.get("schema_version", 1) != 1:
        raise ValueError("unsupported shared-cache file schema")
    entries = raw.get("entries") or {}
    if not isinstance(entries, dict):
        raise ValueError("shared-cache entries must be an object")

    scanned = sorted(entries)[:max_scan]
    verdicts = {key: _verdict(key, entries[key], current) for key in scanned}
    doomed = [key for key in scanned if verdicts[key] != "fresh"][:max_deletions]
    for key in doomed:
        del entries[key]

    raw["entries"] = entries
    if doomed:
        raw["updated_at"] = current.isoformat()
    rendered = render_json(raw)
    if doomed and not dry_run:
        await gist.save_files({MODEL_CACHE_FILENAME: rendered}, expected=snapshot)

    stats = raw.get("stats") or {}
    return {
        "schema_version": 1,
        "status": "preview" if dry_run else "complete",
        "dry_run": dry_run,
        "updated_at": current.isoformat(),
        "hits": int(stats.get("hits", 0)),
        "misses": int(stats.get("misses", 0)),
        "stale": int(stats.get("stale", 0)) + sum(v == "expired" for v in verdicts.values()),
        "evictions": len(doomed),
        "conflicts": int(stats.get("conflicts", 0)),
        "errors": int(stats.get("errors", 0)) + sum(v == "invalid" for v in verdicts.values()),
        "scanned": len(scanned),
        "remaining": len(entries),
        "estimated_bytes": len(rendered.encode()),
    }
