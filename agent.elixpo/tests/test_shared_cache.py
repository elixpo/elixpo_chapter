"""Shared TTL cache and Cache Janitor, against an in-memory revisioned Gist."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import pytest
from agents.cache_janitor.core import sweep
from lib.github.gists import MODEL_CACHE_FILENAME, GistConflictError, GistSnapshot
from lib.state.gist_memory import ModelCacheEntry, ModelCacheMemory
from rtk import Budget, Router
from rtk.models import ChatCompletionResponse, Choice, Message, Usage
from rtk.shared_cache import SharedCache, contains_secret, render_capped

NOW = datetime(2026, 12, 15, tzinfo=timezone.utc)
POLICY = {"schema_version": 1, "config_version": 1, "namespaces": {"model.triage": {"ttl_seconds": 3600}}}


class MemoryGist:
    def __init__(self, files=None):
        self.files = dict(files or {})
        self.version = 1
        self.saves = 0
        self.fail = False

    async def snapshot(self):
        if self.fail:
            raise RuntimeError("gist outage")
        return GistSnapshot(files=dict(self.files), revision=f"r{self.version}")

    async def save_files(self, files, *, expected):
        if self.fail:
            raise RuntimeError("gist outage")
        if expected.revision != f"r{self.version}":
            raise GistConflictError("stale")
        self.files.update(files)
        self.version += 1
        self.saves += 1
        return await self.snapshot()


def _cache(gist=None, now=NOW):
    return SharedCache(POLICY, gist=gist, now=lambda: now)


def _entries(gist):
    return json.loads(gist.files[MODEL_CACHE_FILENAME])["entries"]


@pytest.mark.asyncio
async def test_miss_then_hit_shared_across_runs_and_unlisted_namespace_is_never_cached():
    gist = MemoryGist()
    first = _cache(gist)
    key = first.key("model.triage", "a")
    assert await first.get("model.triage", key) is None
    assert first.put("model.triage", key, "value")
    assert not first.put("model.other", first.key("model.other", "a"), "value")
    await first.aclose()

    second = _cache(gist)
    assert await second.get("model.triage", key) == "value"
    assert second.stats["hits"] == 1
    assert json.loads(gist.files[MODEL_CACHE_FILENAME])["stats"]["misses"] == 1


@pytest.mark.asyncio
async def test_expiry_and_revision_change_are_misses():
    gist = MemoryGist()
    writer = _cache(gist)
    key = writer.key("model.triage", "a")
    writer.put("model.triage", key, "value", revision="sha-1")
    await writer.aclose()

    assert await _cache(gist).get("model.triage", key, revision="sha-2") is None
    late = _cache(gist, now=NOW + timedelta(hours=2))
    assert await late.get("model.triage", key, revision="sha-1") is None
    assert late.stats["stale"] == 1


@pytest.mark.asyncio
async def test_corrupt_file_and_contradictory_entry_are_misses():
    corrupt = _cache(MemoryGist({MODEL_CACHE_FILENAME: "{not json"}))
    assert await corrupt.get("model.triage", "model.triage:x") is None
    assert corrupt.stats["errors"] == 1

    gist = MemoryGist()
    writer = _cache(gist)
    key = writer.key("model.triage", "a")
    writer.put("model.triage", key, "value")
    await writer.aclose()
    entries = _entries(gist)
    entries[key]["namespace"] = "model.summarize"
    gist.files[MODEL_CACHE_FILENAME] = json.dumps({"schema_version": 1, "entries": entries})
    assert await _cache(gist).get("model.triage", key) is None


@pytest.mark.asyncio
async def test_concurrent_writers_both_survive():
    gist = MemoryGist()
    one, two = _cache(gist), _cache(gist)
    await one.get("model.triage", "model.triage:none")
    await two.get("model.triage", "model.triage:none")
    one.put("model.triage", one.key("model.triage", "1"), "one")
    two.put("model.triage", two.key("model.triage", "2"), "two")
    await one.aclose()
    await two.aclose()  # its snapshot is stale: conflict, reload, merge, save

    assert {entry["value"] for entry in _entries(gist).values()} == {"one", "two"}
    assert json.loads(gist.files[MODEL_CACHE_FILENAME])["stats"]["conflicts"] == 1


@pytest.mark.asyncio
async def test_outage_falls_back_to_local_copy_without_raising():
    gist = MemoryGist()
    gist.fail = True
    cache = _cache(gist)
    key = cache.key("model.triage", "a")
    assert await cache.get("model.triage", key) is None
    cache.put("model.triage", key, "value")
    assert await cache.get("model.triage", key) == "value"
    await cache.aclose()
    assert cache.stats["errors"] == 1


def test_secrets_are_never_cached(monkeypatch):
    monkeypatch.setenv("SOME_API_TOKEN", "plain-looking-value-123")
    cache = _cache()
    key = cache.key("model.triage", "a")
    for value in (
        "token ghp_" + "a" * 36,
        "Authorization: Basic abc",
        "-----BEGIN RSA PRIVATE KEY-----",
        "echo plain-looking-value-123",
    ):
        assert contains_secret(value)
        assert not cache.put("model.triage", key, value)
    assert not contains_secret("ordinary triage result")


class FakeClient:
    def __init__(self, content="SAFE"):
        self.calls = 0
        self.content = content

    async def chat(self, **_):
        self.calls += 1
        return ChatCompletionResponse(
            id="r",
            choices=[Choice(index=0, message=Message(role="assistant", content=self.content), finish_reason="stop")],
            usage=Usage(prompt_tokens=90, completion_tokens=10, total_tokens=100),
        )

    async def close(self):
        return None


class FakeLedger:
    def __init__(self):
        self.rows = []

    def record(self, **row):
        self.rows.append(row)


def _router(client, ledger=None, cache=None):
    return Router(
        "t",
        models={"roles": {"triage": {"model": "m"}}},
        api_key="k",
        budget=Budget("t", limit=10_000),
        client_factory=lambda *_: client,
        ledger=ledger,
        cache=cache or _cache(),
    )


def _must_be_safe(response):
    if response.choices[0].message.content != "SAFE":
        raise ValueError("rejected")


@pytest.mark.asyncio
async def test_router_hit_skips_model_and_budget_and_records_savings():
    client, ledger = FakeClient(), FakeLedger()
    router = _router(client, ledger)
    messages = [Message(role="user", content="classify this")]
    await router.call("triage", messages, effort="low", validate=_must_be_safe)
    spent = router.budget.spent
    again = await router.call("triage", messages, effort="low", validate=_must_be_safe)
    await router.call("triage", [Message(role="user", content="edited")], effort="low", validate=_must_be_safe)

    assert again.choices[0].message.content == "SAFE"
    assert client.calls == 2
    assert router.budget.spent == 2 * spent
    hit = ledger.rows[1]
    assert hit["usage"].total_tokens == 0
    assert {"cache": "hit", "saved_tokens": 100}.items() <= hit["extra"].items()
    assert hit["extra"]["fingerprint"] == ledger.rows[0]["extra"]["fingerprint"]


def _gist_with(entries):
    return MemoryGist({MODEL_CACHE_FILENAME: json.dumps({"schema_version": 1, "entries": entries})})


def _entry(namespace, *, expires):
    return {
        "namespace": namespace,
        "source_hash": "",
        "value": "v",
        "created_at": (NOW - timedelta(days=2)).isoformat(),
        "expires_at": expires.isoformat(),
    }


@pytest.mark.asyncio
async def test_janitor_deletes_only_expired_or_invalid_within_bounds_and_reruns_idempotently():
    entries = {f"model.triage:old{i}": _entry("model.triage", expires=NOW - timedelta(days=1)) for i in range(5)}
    entries["model.triage:fresh"] = _entry("model.triage", expires=NOW + timedelta(days=1))
    entries["model.triage:broken"] = {"namespace": "model.triage"}
    entries["model.safety:liar"] = _entry("model.triage", expires=NOW + timedelta(days=1))
    gist = _gist_with(entries)

    preview = await sweep(gist, max_deletions=3, dry_run=True, now=NOW)
    assert preview["evictions"] == 3 and gist.saves == 0

    first = await sweep(gist, max_deletions=3, now=NOW)
    assert first["evictions"] == 3 and len(_entries(gist)) == 5
    second = await sweep(gist, max_deletions=3, now=NOW)
    third = await sweep(gist, max_deletions=3, now=NOW)
    assert second["evictions"] == 3 and third["evictions"] == 1
    assert list(_entries(gist)) == ["model.triage:fresh"]

    saves = gist.saves
    rerun = await sweep(gist, now=NOW)
    assert rerun["evictions"] == 0 and gist.saves == saves
    assert set(rerun) >= {"hits", "misses", "stale", "evictions", "conflicts", "errors", "estimated_bytes"}


@pytest.mark.asyncio
async def test_janitor_scan_limit_bounds_work():
    entries = {f"model.triage:{i:03}": _entry("model.triage", expires=NOW - timedelta(days=1)) for i in range(10)}
    gist = _gist_with(entries)
    health = await sweep(gist, max_scan=4, max_deletions=100, now=NOW)
    assert health["scanned"] == 4 and health["evictions"] == 4 and health["remaining"] == 6


@pytest.mark.asyncio
async def test_router_caches_only_validated_calls():
    unvalidated = FakeClient()
    router = _router(unvalidated)
    messages = [Message(role="user", content="x")]
    await router.call("triage", messages)
    await router.call("triage", messages)
    assert unvalidated.calls == 2  # no validate hook: never cached

    rejected = FakeClient(content="garbage")
    cache = _cache()
    router = _router(rejected, cache=cache)
    for _ in range(2):
        response = await router.call("triage", messages, validate=_must_be_safe)
        assert response.choices[0].message.content == "garbage"  # the caller still sees it and raises
    assert rejected.calls == 2 and cache._pending == {}


@pytest.mark.asyncio
async def test_cached_response_that_fails_validation_is_not_replayed():
    cache = _cache()
    client = FakeClient()
    router = _router(client, cache=cache)
    messages = [Message(role="user", content="x")]
    await router.call("triage", messages, validate=lambda r: None)
    await router.call("triage", messages, validate=_must_be_safe)
    assert client.calls == 1
    def reject(_):
        raise ValueError("now invalid")

    await router.call("triage", messages, validate=reject)
    assert client.calls == 2


def test_cache_file_is_capped_by_evicting_oldest_entries():
    memory = ModelCacheMemory(
        entries={
            f"model.triage:{i:03}": ModelCacheEntry(
                namespace="model.triage",
                source_hash="",
                value="x" * 10_000,
                created_at=(NOW + timedelta(minutes=i)).isoformat(),
                expires_at=(NOW + timedelta(days=1)).isoformat(),
            )
            for i in range(100)
        }
    )
    text = render_capped(memory, limit=200_000)
    assert len(text.encode()) <= 200_000
    kept = sorted(json.loads(text)["entries"])
    assert kept and kept[-1] == "model.triage:099"  # newest survive
    assert kept[0] != "model.triage:000"
    assert render_capped(memory, limit=200_000) == text  # already under the cap: unchanged
