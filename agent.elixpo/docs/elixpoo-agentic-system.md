# How the Elixpoo agentic system works

This page explains when Elixpoo runs, what it does, and when it calls a
language model. The short version: **most of the system is deterministic.**
A model is called only for work that needs judgement on human-written text:
triaging an issue or pull request, answering an `@elixpoo` mention, reviewing a
pull request, and writing GitHub Discussions posts. Everything else, including
merge memory, welcomes, rollouts, audits, cache and Gist maintenance, is plain
code with no model call.

## Where it runs

- **Runtime:** this repository (`elixpo/agent.elixpo`). The Python packages in
  `agents/`, `rtk/` and `lib/` do the work.
- **Reusable workflows:** `elixpoo-{triage,mention,review,merge-memory}-reusable.yml`
  in `.github/workflows/`. They check out the runtime at
  `vars.ELIXPOO_RUNTIME_REF`, or the `v2` tag when that is unset.
- **Satellite repositories:** each Elixpo repository has thin callers copied
  from `distribution/workflows/`, pinned to `@v2`. `rollout-prs.yml` opens the
  pull requests that install or update them.
- **Deploying a runtime change:** merging to `main` changes agent.elixpo only.
  Moving the `v2` tag to a new commit changes every satellite repository at once.

## When a model is called

All model traffic goes through `rtk.Router` to Pollinations
(`gen.pollinations.ai`). Code asks for a **role** and
[`config/models.yaml`](../config/models.yaml) maps roles to models.

| Role | Model | Used by | Calls per event |
| --- | --- | --- | --- |
| `triage` | `openai/gpt-5.4-nano` | Elixpoo triage | 1 per human-authored issue or PR event |
| `repository_agent` | `openai/gpt-5.4-nano` | `@elixpoo` mentions, PR reviews | 1 per mention or reviewed commit |
| `discussions` | `openai/gpt-5.4-nano` | Discussions posts and replies | 1 per post or reply |
| `safety` | `qwen-safety` | Gate before posting model-written text publicly | 1 per public post |
| `classify` | `openai/gpt-5.4-nano` | Older squads (not on the v2 event path) | — |

Every configured model must be free-tier: `paid_only: false` at
<https://gen.pollinations.ai/text/models>. Paid-only models draw on paid pollen
and fail with 402 once it runs out. `python -m rtk.model_audit` enforces this,
and `security-gates.yml` runs it on pushes and on a schedule.

## Workflow by workflow

### Elixpoo triage: model, usually silent

- **Trigger:** issues opened, reopened or edited; pull requests opened,
  reopened, edited or marked ready for review.
- **Deterministic first:**
  - Fork PRs get no secrets, so they are skipped.
  - Bot-authored items (Dependabot, rollout PRs, elixpoo's own) are skipped
    before any model call.
- **Model:** one `triage` call classifies the item into labels and Project
  fields. The allowed values come from `config/elixpoo_v2.yaml`, and anything
  outside that allowlist is dropped in code.
- **Output:**
  - Labels and Project fields.
  - A comment only on a **human-authored issue**, only when the author must
    supply missing information, and **at most once per issue**. That comment
    passes the `safety` gate before it is posted.
  - Pull requests never get a triage comment; they get the review.
- **Cache:** results are cached by content in the shared TTL cache for 7 days,
  so an edit that changes nothing re-uses the earlier answer.

### `@elixpoo` mentions: model only on an exact mention

- **Trigger:** issue or PR opened or edited, comments, reviews and review comments.
- **Deterministic first:**
  - Text without an exact `@elixpoo` is ignored with no model call.
  - Elixpoo's own posts are ignored, so it never replies to itself.
  - Duplicates are detected by an idempotency marker.
  - Coding requests get a fixed refusal text with no model call.
- **Model:** one `repository_agent` call plans a typed metadata action.
  Permissions are decided in code from the actor's repository role, never by
  the model.
- **Output:** one reply, after the `safety` gate, plus any allowed label or
  Project change.

### Pull request review: model, posts only real findings

- **Trigger:** pull requests opened, reopened, ready for review, or a new push.
- **Deterministic first:**
  - Fork PRs are skipped (no secrets).
  - Bot-authored PRs are skipped.
  - Draft PRs are skipped; the review runs when the PR is marked ready.
  - A commit that has already been reviewed is skipped, using the review marker.
- **Model:** one `repository_agent` call with the diff (capped at 50,000
  characters), changed files, commits, linked issues and repository guidance.
- **Output:** a COMMENT review only when there is at least one finding, after
  the `safety` gate. A clean PR gets no comment.

### Merge memory: no model

- **Trigger:** a pull request is merged.
- **Work:**
  - Records the merge (title, author, labels, changed areas, a summary, and
    breaking/migration/release flags) in the follow-up Gist.
  - Announces it on Discord for public repositories.
- **Summary:** the PR title plus the first paragraph of its body, built in code.
  This used to be a model call on every merge.

### GitHub Discussions (`discussions.yml`): model only when a post is due

- **Merges and the pulse:**
  - A heuristic mood score (`agents/discussions/mood.py`) decides whether a
    post is due at all.
  - A 6-hour cooldown limits autonomous posts.
  - The model writes a draft only after those code checks pass, then the
    `safety` gate runs.
- **Weekly Q&A:** at most one per day, with the same cooldown; one draft call
  plus the safety gate.
- **Replies:** only to comments that mention the bot. The every-10-minutes
  `poll-mentions` schedule reads GraphQL cursors and calls no model unless it
  finds a new mention.

### Deterministic jobs: no model, ever

| Workflow | Schedule | What it does |
| --- | --- | --- |
| `elixpoo-pr-welcome.yml` | every 15 min | Fixed welcome text on outside contributors' PRs, once per PR |
| `rollout-prs.yml` | manual | Opens caller-update PRs in satellite repositories; the PR text is fixed |
| `repository-standard-audit.yml` | weekly | Checks repository settings against `config/repository_standard.yaml` |
| `cache-janitor.yml` | daily | Removes expired entries from the shared model cache |
| `gist-custodian.yml` | weekly | Compacts and repairs Gist memory |
| `copyright-year.yml` | 1 January | Bumps the LICENSE year and opens a PR with `GITHUB_TOKEN` |
| `security-gates.yml` | push, schedule | Token-policy audit and the free-tier model audit (reads the public catalog; no model call) |

## Cost controls

1. **Code decides whether a model runs.** Mentions need an exact `@elixpoo`,
   reviews skip drafts, bots, forks and commits already reviewed, triage skips
   bots and forks, and Discussions need a mood score and the cooldown.
2. **Free-tier models only,** enforced by `rtk.model_audit`.
3. **Shared TTL cache.**
   - Identical requests within the TTL re-use a stored answer instead of
     calling Pollinations again.
   - The cached namespaces are triage, discussions and safety (see
     [`config/cache.yaml`](../config/cache.yaml) and
     [shared-cache.md](shared-cache.md)).
   - `repository_agent` answers are not cached because they can quote private
     code.
4. **Per-run token budgets:** 20,000 tokens for an Elixpoo v2 run and 12,000
   for a Discussions run. The router aborts a run that goes over.
5. **No safety call on fixed text.** The safety gate runs only on text a model
   wrote. Fixed messages, such as welcomes, rollout PRs and the coding refusal,
   skip it.
6. **Small output budgets.** Structured calls ask for at most 1,400 output
   tokens.
   - Reasoning models can spend the whole budget thinking and then fail with
     `output_token_limit_exceeded`. That is why `repository_agent` moved from
     DeepSeek V4.1 Flash to `gpt-5.4-nano`.
   - Pollinations' error body is now kept in the exception, so this kind of
     failure shows in the log.

## Credentials

| Secret / variable | Used for |
| --- | --- |
| `ELIXPO_POLLINATIONS_API_KEY` | Model calls: triage, mentions, review, Discussions |
| `ELIXPOO_GITHUB_AGENTIC_TOKEN` | Reading and commenting as elixpoo (contents read only) |
| `ELIXPOO_GITHUB_PROJECT_TOKEN` + `ELIXPO_GITHUB_PROJECT_OWNER` / `_NUMBER` | Project fields |
| `ELIXPOO_GIST_AGENTIC_TOKEN` + `ELIXPOO_FOLLOWUP_GIST_ID` / `ELIXPOO_CACHE_GIST_ID` | Merge memory and the shared cache |
| `ELIXPOO_GITHUB_DISCUSSIONS_TOKEN` | Discussions GraphQL |
| `ELIXPOO_GITHUB_ROLLOUT_TOKEN` | Rollout PRs and the repository-standard audit |

[`config/token_policy.yaml`](../config/token_policy.yaml) lists which
workflows may use each restricted secret, and the token audit fails CI on any
other use. Merge memory no longer needs the Pollinations key. Its reusable
workflow still accepts the `pollinations_key` secret so that existing satellite
callers keep working.
