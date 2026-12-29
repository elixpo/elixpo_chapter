# Elixpoo

Elixpoo is Elixpo's organization-wide GitHub project-management agent. One central runtime keeps routine repository administration consistent without becoming a coding agent.

Elixpoo v2 can:

- classify issues and pull requests with a centrally allowed label taxonomy;
- add each opted-in item to GitHub Project V2 and update supported fields;
- answer exact `@elixpoo` mentions from Elixpo organisation members and apply the metadata changes they ask for: titles, descriptions, labels, assignees, Project fields, and review requests to maintainers;
- review a pull request in detail, COMMENT-only, when an organisation member asks;
- answer mentions and curate activity on the canonical `elixpo/elixpo` Discussions surface;
- record one compact, schema-versioned Gist entry after each merged PR.

It never edits repository source, creates solution branches or commits, or opens code-solving pull requests. Requests to fix or implement code receive a deterministic refusal plus a human-oriented planning alternative.

## Architecture

Participating repositories install thin callers from [`distribution/workflows`](distribution/workflows). They invoke three pinned reusable workflows hosted here:

- triage;
- exact mentions (including requested PR reviews);
- merged-change memory.

Mentions from anyone outside the Elixpo organisation get one fixed, polite pointer to a maintainer or the Discord review channel, with no model call. A scheduled sweep posts one welcome comment on every open pull request. See [`docs/elixpoo-agentic-system.md`](docs/elixpoo-agentic-system.md) for when models are and are not used.

Permissions, label and Project-field allowlists, idempotency, revision checks, and mutation authorization are deterministic. Pollinations models are reached only through `rtk.Router` for classification, rewriting, summaries, answers, and review reasoning. Public generated text passes the safety route before publication.

See [`docs/elixpoo-v2.md`](docs/elixpoo-v2.md) for the runtime and authorization contract and [`docs/elixpoo-v2-audit.md`](docs/elixpoo-v2-audit.md) for the migration audit.

## Local checks

```bash
python -m pytest tests/test_elixpoo_v2.py tests/test_elixpoo_v2_workflows.py tests/test_rollout_prs.py
python -m agents.rollout_prs
python -m agents.rollout_audit --repo agent.elixpo
python -m agents.repository_standard
```

The caller rollout audit is read-only. Its source of truth is [`config/elixpoo_rollout.yaml`](config/elixpoo_rollout.yaml); archived and private repositories are excluded unless explicitly opted in. The repository-standard audit separately compares active repositories with [`config/repository_standard.yaml`](config/repository_standard.yaml). It covers merge methods, issue and documentation surfaces, post-merge cleanup, and the protected `main` ruleset while preserving declared repository-specific required checks. Metadata reconciliation is opt-in; branch rulesets are intentionally report-only.

## Repository map

| Path | Purpose |
| --- | --- |
| `agents/elixpoo_v2/` | Central triage, mention, review, Project, and merge-memory runtime |
| `skills/` | Focused v2 operating contracts |
| `rtk/` | Pollinations routing, budgets, compression, cache, and ledger |
| `lib/` | GitHub, state, configuration, and shared deterministic plumbing |
| `distribution/workflows/` | Copy-ready callers for participating repositories |
| `config/elixpoo_v2.yaml` | Metadata allowlists and public limits |
| `config/elixpoo_rollout.yaml` | Organization rollout manifest |
| `config/repository_standard.yaml` | Repository settings and branch-ruleset policy |
| `agent.elixpo/` | Read-only public operations dashboard |

## Required configuration

- `ELIXPO_POLLINATIONS_API_KEY`
- `ELIXPOO_GITHUB_AGENTIC_TOKEN`
- `ELIXPOO_GITHUB_PROJECT_TOKEN`, `ELIXPO_GITHUB_PROJECT_OWNER`, `ELIXPO_GITHUB_PROJECT_NUMBER`
- `ELIXPOO_GIST_AGENTIC_TOKEN`, `ELIXPOO_FOLLOWUP_GIST_ID`
- `ELIXPOO_GITHUB_DISCUSSIONS_TOKEN` in the canonical Discussions host

Exact fine-grained permissions are documented in [`distribution/README.md`](distribution/README.md).

Historical Scout → Solve implementation remains available only as disconnected reference under [`docs/archive/autonomous-contributor`](docs/archive/autonomous-contributor/README.md).
The exact final pre-v1 snapshot is tagged [`legacy-autonomous-contributor-v1`](https://github.com/elixpo/agent.elixpo/tree/legacy-autonomous-contributor-v1).
