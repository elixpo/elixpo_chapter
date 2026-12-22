"""Shared TTL cache: one file in a dedicated private Gist, plus a per-run local copy.

The cache only saves work and is never treated as the source of truth. It
never raises: corrupt, contradictory, expired or revision-mismatched entries
are misses. If the Gist is unreachable, the run continues on the local copy
and then on the uncached path. Writes are buffered and saved once, in
`aclose()`, through the revision-checked `RevisionedGist`. A concurrent write
is retried on a fresh snapshot, so one run cannot silently overwrite another.

TTLs live in config/cache.yaml, one per namespace. A namespace missing from
that file is never cached.
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import structlog
import yaml
from lib.github.gists import MODEL_CACHE_FILENAME, GistConflictError, render_json
from lib.state.gist_memory import ModelCacheEntry, ModelCacheMemory

from rtk.cache import cache_key

log = structlog.get_logger()

STAT_NAMES = ("hits", "misses", "stale", "conflicts", "errors")
# The Gist API truncates files near 1 MB and RevisionedGist refuses truncated files,
# so the cache file is kept well below that.
MAX_FILE_BYTES = 700_000

_SECRET = re.compile(
    r"gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}"
    r"|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bauthorization\s*:|\bbearer\s+[A-Za-z0-9._~+/=-]{12,}",
    re.IGNORECASE,
)
_SECRET_ENV_NAME = re.compile(r"TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL", re.IGNORECASE)


def contains_secret(text: str) -> bool:
    """True when text holds a credential shape or the raw value of a secret-named env var."""
    if _SECRET.search(text):
        return True
    return any(
        len(value) >= 12 and value in text
        for name, value in os.environ.items()
        if _SECRET_ENV_NAME.search(name)
    )


def _time(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def render_capped(memory: ModelCacheMemory, limit: int = MAX_FILE_BYTES) -> str:
    """Render the cache file, evicting the oldest entries until it fits under `limit` bytes."""
    text = render_json(memory.model_dump(mode="json"))
    excess = len(text.encode()) - limit
    if excess <= 0:
        return text
    # Compact JSON is smaller than the indented file, so this removes at least enough.
    for key in sorted(memory.entries, key=lambda k: memory.entries[k].created_at):
        if excess <= 0:
            break
        excess -= len(json.dumps({key: memory.entries.pop(key).model_dump(mode="json")}).encode())
    return render_json(memory.model_dump(mode="json"))


def load_policy(path: str | Path) -> dict[str, Any]:
    policy = yaml.safe_load(Path(path).read_text()) or {}
    if policy.get("schema_version") != 1:
        raise ValueError("unsupported cache policy schema")
    return policy


class SharedCache:
    def __init__(self, policy: dict[str, Any], *, gist=None, api=None, now=None):
        self.policy = policy
        self.gist = gist
        self._api = api
        self._now = now or (lambda: datetime.now(timezone.utc))
        self._snapshot = None
        self._loaded = False
        self._local: dict[str, ModelCacheEntry] = {}
        self._pending: dict[str, ModelCacheEntry] = {}
        self.stats = dict.fromkeys(STAT_NAMES, 0)

    @classmethod
    def from_settings(cls) -> SharedCache:
        from lib.config import settings

        policy = load_policy(settings.config_dir / "cache.yaml")
        token, gist_id = settings.followups.gist_token, settings.followups.cache_gist_id
        if not (token and gist_id):
            return cls(policy)
        from lib.github.api import GitHubAPI
        from lib.github.gists import RevisionedGist

        api = GitHubAPI.from_token(token)
        return cls(policy, gist=RevisionedGist(api, gist_id), api=api)

    def ttl(self, namespace: str) -> timedelta | None:
        seconds = ((self.policy.get("namespaces") or {}).get(namespace) or {}).get("ttl_seconds")
        return timedelta(seconds=int(seconds)) if seconds else None

    def key(self, namespace: str, *parts: str) -> str:
        return cache_key(namespace, str(self.policy.get("config_version", 1)), *parts)

    async def _load(self) -> None:
        if self._loaded or self.gist is None:
            return
        self._loaded = True
        try:
            self._snapshot = await self.gist.snapshot()
            raw = json.loads(self._snapshot.files.get(MODEL_CACHE_FILENAME, "").strip() or "{}")
            if raw.get("schema_version", 1) != 1:
                raise ValueError("unsupported cache file schema")
            for key, item in (raw.get("entries") or {}).items():
                try:
                    self._local.setdefault(key, ModelCacheEntry.model_validate(item))
                except ValueError:
                    self.stats["stale"] += 1
        except Exception as exc:
            self._fail("load", exc)

    def _fail(self, operation: str, exc: Exception) -> None:
        # Outage or corruption: stay on the local copy for the rest of this run.
        self.stats["errors"] += 1
        self.gist = None
        log.warning("shared_cache.unavailable", operation=operation, error=str(exc)[:300])

    async def get(self, namespace: str, key: str, revision: str = "") -> str | None:
        """Return a fresh value bound to `revision`, or None."""
        if self.ttl(namespace) is None:
            return None
        try:
            await self._load()
            entry = self._local.get(key)
            if entry is None:
                self.stats["misses"] += 1
                return None
            now = self._now()
            if (
                entry.namespace != namespace
                or not key.startswith(f"{namespace}:")
                or entry.source_hash != revision
                or not _time(entry.created_at) <= now < _time(entry.expires_at)
            ):
                self.stats["stale"] += 1
                self.stats["misses"] += 1
                return None
            self.stats["hits"] += 1
            return entry.value
        except Exception as exc:
            self.stats["errors"] += 1
            log.warning("shared_cache.get_failed", error=str(exc)[:300])
            return None

    def put(self, namespace: str, key: str, value: str, revision: str = "") -> bool:
        """Buffer a value. Refuses unconfigured namespaces, oversize values and anything secret-shaped."""
        ttl = self.ttl(namespace)
        if ttl is None or contains_secret(value):
            return False
        now = self._now()
        try:
            entry = ModelCacheEntry(
                namespace=namespace,
                source_hash=revision,
                value=value,
                created_at=now.isoformat(),
                expires_at=(now + ttl).isoformat(),
            )
        except ValueError:
            return False
        self._local[key] = entry
        self._pending[key] = entry
        return True

    async def flush(self, attempts: int = 3) -> None:
        """Merge buffered entries and counters into the Gist with optimistic concurrency."""
        if self.gist is None or not (self._pending or self.stats["hits"] or self.stats["misses"]):
            return
        for _ in range(attempts):
            try:
                snapshot = self._snapshot or await self.gist.snapshot()
                memory = ModelCacheMemory.model_validate(
                    json.loads(snapshot.files.get(MODEL_CACHE_FILENAME, "").strip() or "{}")
                )
                memory.entries.update(self._pending)
                for name in STAT_NAMES:
                    memory.stats[name] = memory.stats.get(name, 0) + self.stats[name]
                now = self._now()
                memory.prune(now=now)
                memory.updated_at = now.isoformat()
                await self.gist.save_files({MODEL_CACHE_FILENAME: render_capped(memory)}, expected=snapshot)
                self._pending.clear()
                self.stats = dict.fromkeys(STAT_NAMES, 0)
                return
            except GistConflictError:
                self.stats["conflicts"] += 1
                self._snapshot = None
            except Exception as exc:
                self._fail("flush", exc)
                return
        log.warning("shared_cache.flush_abandoned", conflicts=self.stats["conflicts"])

    async def aclose(self) -> None:
        try:
            await self.flush()
        finally:
            if self._api is not None:
                await self._api.close()
