# Shared TTL cache and Cache Janitor

`rtk.shared_cache.SharedCache` lets squads reuse model results across runs
without a database. The values live in one file, `elixpoo-model-cache.json`,
in a dedicated private Gist. The cache is only an optimization. A miss,
corruption or outage always falls back to the uncached path and never fails a
squad or skips a safety gate.

## Setup

1. Create a **secret** Gist owned by the account behind `ELIXPOO_GIST_AGENTIC_TOKEN`.
   Give it one file, `elixpoo-model-cache.json`, containing
   `{"schema_version": 1, "entries": {}}`.
2. Save the Gist ID as the **organization** Actions variable
   `ELIXPOO_CACHE_GIST_ID`, visible to all repositories. It is an identifier,
   not a credential.
3. Workflows that should share the cache need both `ELIXPOO_GIST_AGENTIC_TOKEN`
   and `ELIXPOO_CACHE_GIST_ID` in their environment. `discussions.yml` and
   `cache-janitor.yml` have them. The triage, mention and review reusable
   workflows take an optional `gist_token` secret, which the distributed callers
   pass. A run without them still uses a per-run in-memory cache.

The reusable workflows pass the Gist ID only when the calling repository is
public (`github.event.repository.private == false`). A secret Gist is readable
by anyone who has its ID, and Actions logs show variable values, so private
repositories stay on the per-run cache. Runs started by fork pull requests get
no secrets and also stay on the per-run cache.

Only namespaces listed in `config/cache.yaml` are cached. Mentions and reviews
answer through the `repository_agent` role, which is deliberately not listed:
its drafts are stored before the safety check runs, so a rejected draft would
sit in the Gist. For those two workflows only the `safety` verdicts are shared.

Keep this Gist separate from `ELIXPOO_FOLLOWUP_GIST_ID`, so cache churn never
conflicts with follow-up or Discussion memory writes.

## Keys

Caching is opt-in per call. `Router.call` uses the cache only when the caller
passes `validate`, a hook that raises on any response the caller would reject.
A fresh response is stored only if it passes, and a cached one is replayed only
if it still passes, so a malformed answer is never replayed for a whole TTL.
The structured, summary and safety calls in `agents/elixpoo_v2/model.py` and
`agents/discussions/core.py` pass their own parsers as `validate`.

The namespace is `model.<role>`. The key is a SHA-256 over:

- `config_version` from `config/cache.yaml`;
- the role and the resolved model;
- the normalized messages and the tool schemas;
- effort, `max_tokens` and `tool_choice`.

Any change to the evidence, prompt, model or schema is a new key. That includes
an edited issue body, a new diff, or different text sent to `safety`, so a
cached safety verdict never outlives the text it checked. Callers that cache
other work pass a `revision` (SHA, `updated_at` or ETag). An entry is returned
only when its stored revision matches.

An entry is returned only if all of these hold. Anything else is counted as a
miss.

- the file uses `schema_version` 1;
- the entry parses;
- its namespace matches both the request and the key prefix;
- its revision matches;
- `created_at <= now < expires_at`.

## What is never cached

`put` refuses any value that contains a GitHub token, an `sk-` key, a private
key block, an `Authorization:` header, a bearer token, or the raw value of any
environment variable whose name contains TOKEN, SECRET, KEY, PASSWORD or
CREDENTIAL. Keys are hashes, so prompts are never stored.

## TTLs

TTLs are set per namespace in `config/cache.yaml`. A namespace that isn't
listed is never cached. `model.repository_agent` is left out on purpose: its
answers and reviews can quote private-repository code, and anyone with a secret
Gist's URL can read it. To flush everything after a prompt or schema change,
bump `config_version`.

## Concurrency and accounting

Writes are buffered and saved once, when the router closes, through
`RevisionedGist`, which checks the revision and ETag. If another run wrote
first, the cache reloads, merges, and retries up to three times. After that it
gives up and logs `shared_cache.flush_abandoned`; nothing is overwritten.

The Gist API truncates files near 1 MB, and a truncated file can't be read. So
every flush keeps the file under 700 KB, evicting the oldest entries first.

A hit skips the model call and the budget charge. The token ledger records a
zero-usage row with `"cache": "hit"` and `"saved_tokens"`, so cached output is
never counted as new spend.

## Cache Janitor

`agents.cache_janitor` runs daily from `.github/workflows/cache-janitor.yml`
and can be started by hand (manual runs default to a dry run). It:

- makes no model calls and never posts, comments or opens branches or PRs;
- inspects at most `--max-scan` entries (default 1000);
- deletes at most `--max-deletions` (default 200), and only expired or invalid
  entries;
- stops after `--timeout` seconds (default 120);
- exits 75 when the Gist changed during the sweep;
- writes `state/cache_health.json` with hits, misses, stale entries,
  evictions, conflicts, errors and estimated bytes. The workflow uploads it as
  the `cache-health` run artifact (kept 30 days) rather than committing it,
  because `main` only accepts pull requests.

```bash
python -m agents.cache_janitor --dry-run
python -m agents.cache_janitor
```

## Recovery

- **Unreadable file or unknown schema.** The janitor fails instead of
  resetting, and squads treat the cache as an outage and run uncached. Inspect
  the Gist, then replace the file with `{"schema_version": 1, "entries": {}}`.
  This loses only re-derivable values.
- **Bad cached results.** Bump `config_version` in `config/cache.yaml`. The
  next janitor runs purge the old entries as they expire.
- **Turn the shared cache off.** Unset `ELIXPOO_CACHE_GIST_ID`. To stop caching
  a role, remove its namespace from `config/cache.yaml`.
