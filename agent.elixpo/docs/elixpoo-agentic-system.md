# How the Elixpoo agentic system works

This page explains when Elixpoo runs, what it does, and when it calls a
language model. The short version: **most of the system is deterministic.**
A model is called only for work that needs judgement on human-written text:
triaging an issue or pull request, answering an `@elixpoo` mention from an
Elixpo organisation member (including a requested pull request review), and
writing GitHub Discussions posts. Everything else, including
merge memory, welcomes, rollouts, audits, cache and Gist maintenance, is plain
code with no model call.

## Where it runs

- **Runtime:** this repository (`elixpo/agent.elixpo`). The Python packages in
  `agents/`, `rtk/` and `lib/` do the work.
- **Reusable workflows:** `elixpoo-{triage,mention,merge-memory}-reusable.yml`
  in `.github/workflows/`. `elixpoo-review-reusable.yml` is retired: it never
  starts a runner and stays only so that old callers keep resolving. They check out the runtime at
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
| `repository_agent` | `openai/gpt-5.4-nano` | `@elixpoo` mentions from org members, including requested reviews | 1 per mention |
| `discussions` | `openai/gpt-5.4-nano` | Discussions posts and replies | 1 per post or reply |
| `safety` | `openai/gpt-5.4-nano` (no free guard model is left) | Gate before posting model-written text publicly | 1 per public post |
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
- **Already triaged costs nothing:** an item that already has a board, a
  priority and a type (set by anyone) gets no model call. Values a person set
  are never changed; triage only fills what is empty.
- **Model:** otherwise one `triage` call picks the board (Bugs, Feature,
  Support or Dev), the type, the priority and up to two area labels. The
  choices come from `boards` and `labels` in `config/elixpoo_v2.yaml`; anything
  else is dropped in code.
- **Output:**
  - The item on its board (org Projects 2, 3, 4, 5) with Status (Todo for
    issues, In Progress for PRs) and Priority filled.
  - The board label (BUGS, FEATURE, SUPPORT, DEV), the priority label (URGENT,
    HIGH, MEDIUM, LOW), the type label (TYPE: BUG, ...) and area labels;
    `needs-triage` is removed.
  - For issues, the org issue type (Bug, Feature, Task).
  - A comment only on a **human-authored issue**, only when the author must
    supply missing information, and **at most once per issue**. That comment
    passes the `safety` gate before it is posted.
  - Pull requests never get a triage comment.
- **Cache:** results are cached by content in the shared TTL cache for 7 days,
  so an edit that changes nothing re-uses the earlier answer.
- **Existing items:** the `Elixpoo triage sweep` workflow (manual) runs the same
  rules over every open issue and PR in the org. Its default dry run only lists
  what is missing. A sweep posts no comments.

### `@elixpoo` mentions: org members only

`@elixpoo` works in issues, pull requests, reviews and review comments in every
Elixpo repository that has the mentions caller.

- **Trigger:** issue or PR opened or edited, comments, reviews and review comments.
- **Deterministic first:**
  - Text without an exact `@elixpoo` is ignored with no model call.
  - Elixpoo's own posts are ignored, so it never replies to itself.
  - **Only Elixpo organisation members are answered.** The check uses GitHub's
    `author_association` (`OWNER` or `MEMBER`) on the comment, review or item.
    The org membership API is the fallback; it needs the "Members: read" org
    permission on `ELIXPOO_GITHUB_AGENTIC_TOKEN`. Anyone else gets one fixed,
    polite reply per thread: mention a maintainer, or post in `#review-requests`
    on Discord. No model call, and no second reply in the same thread.
  - elixpoo is an org owner, so its own comments carry `OWNER`. The own-post
    check runs before the member check, so it never answers itself.
  - Duplicates are detected by an idempotency marker.
  - Requests to change code are declined with a fixed message and no model
    call. Elixpoo doesn't change code directly: it never edits files, pushes
    commits, creates branches or opens pull requests.
- **Model:** one `repository_agent` call plans the action. An org member can
  ask for anything GitHub allows on an issue or PR except changing code:
  - a new **title** or rewritten **description**,
  - **labels** (any label that exists in the repository, or a managed one),
    **assignees** and **reviewers** (add or remove),
  - **board**, board **status** and **priority**, issue **type**, **milestone**,
  - **close** (completed, not planned, duplicate), **reopen**, **lock** or
    **unlock**,
  - **sub-issues** (make this a sub-issue of #N, or add #N under it) and new
    **follow-up issues**,
  - **transfer** an issue to another org repository,
  - on PRs: **draft** or **ready for review**, **update the branch**, **re-run
    failed checks**, **merge** (only when GitHub reports it mergeable),
  - a **review** of the pull request (see below), or an answer or summary.
- **Code-side guards:**
  - Closing, reopening, locking, merging, transferring, branch updates,
    re-runs, draft changes, sub-issues and new issues run only when the
    member's own request says so in words; text in the issue or thread can't
    trigger them.
  - Assignees and reviewers must be maintainers, the member who asked, or a
    login written in the request. A PR's author is never its own reviewer.
  - Labels the model invents are dropped. Answers and summaries never change
    anything. Unchanged titles and descriptions are not rewritten.
  - Each change runs on its own; the reply lists what was done and, for
    anything GitHub refused, its reason.
  - Merging, updating a branch and re-running checks need Contents and Actions
    write on `ELIXPOO_GITHUB_AGENTIC_TOKEN`.
- **Output:** one reply after the `safety` gate. When something changed, the
  reply is built in code from what was actually applied, such as "Updated the
  title and requested a review from @ez-vivek.", so it can't claim a change
  that wasn't made.

### Pull request review: only when an org member asks

There is no automatic review. An org member comments `@elixpoo review` (or asks
in their own words) on a pull request.

- **Model:** one `repository_agent` call with the diff (capped at 50,000
  characters), changed files, commits, linked issues and repository guidance,
  with up to 4,000 output tokens for a detailed review.
- **Output:** one COMMENT review: a summary of what the change does, how it
  matches its description and linked issues, test coverage and risks, then
  blocking findings and suggestions with exact paths and lines. It is posted even
  when nothing is found, because someone asked. One request gives one review.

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
- **Where:** all Discussions live in `elixpo/elixpo`.
- **Replies:** model replies only to org members (`authorAssociation` `OWNER`
  or `MEMBER`) who mention the bot. Anyone else gets the same fixed, polite
  pointer as on issues and PRs, once per Discussion. The every-10-minutes `poll-mentions` schedule reads
  GraphQL cursors and calls no model unless it finds a new mention from a
  member. Requests to change code get the same fixed refusal.

### Deterministic jobs: no model, ever

| Workflow | Schedule | What it does |
| --- | --- | --- |
| `elixpoo-pr-welcome.yml` | every 15 min | Fixed welcome text on every open PR in public repos, whoever opened it (except elixpoo itself), once per PR |
| `rollout-prs.yml` | manual | Opens caller-update PRs in satellite repositories; the PR text is fixed |
| `repository-standard-audit.yml` | weekly | Checks repository settings against `config/repository_standard.yaml` |
| `cache-janitor.yml` | daily | Removes expired entries from the shared model cache |
| `gist-custodian.yml` | weekly | Compacts and repairs Gist memory |
| `copyright-year.yml` | 1 January | Bumps the LICENSE year and opens a PR with `GITHUB_TOKEN` |
| `security-gates.yml` | push, schedule | Token-policy audit and the free-tier model audit (reads the public catalog; no model call) |

## Cost controls

1. **Code decides whether a model runs.** Mentions need an exact `@elixpoo`
   from an org member (others get a fixed reply), reviews run only when a member asks, triage skips bots
   and forks, and Discussions need a mood score and the cooldown.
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
6. **Bounded output budgets.** Triage asks for at most 1,400 output tokens,
   mention plans for 3,000 and requested reviews for 4,000.
   - Reasoning models can spend the whole budget thinking and then fail with
     `output_token_limit_exceeded`. That is why `repository_agent` moved from
     DeepSeek V4.1 Flash to `gpt-5.4-nano`.
   - Pollinations' error body is now kept in the exception, so this kind of
     failure shows in the log.

## Credentials

| Secret / variable | Used for |
| --- | --- |
| `ELIXPO_POLLINATIONS_API_KEY` | Model calls: triage, mentions (and requested reviews), Discussions |
| `ELIXPOO_GITHUB_AGENTIC_TOKEN` | Reading, commenting, editing titles and descriptions, labels, assignees and review requests as elixpoo (contents read only; never writes code) |
| `ELIXPOO_GITHUB_PROJECT_TOKEN` + `ELIXPO_GITHUB_PROJECT_OWNER` / `_NUMBER` | Project fields |
| `ELIXPOO_GIST_AGENTIC_TOKEN` + `ELIXPOO_FOLLOWUP_GIST_ID` / `ELIXPOO_CACHE_GIST_ID` | Merge memory and the shared cache |
| `ELIXPOO_GITHUB_DISCUSSIONS_TOKEN` | Discussions GraphQL |
| `ELIXPOO_GITHUB_ROLLOUT_TOKEN` | Rollout PRs and the repository-standard audit |

[`config/token_policy.yaml`](../config/token_policy.yaml) lists which
workflows may use each restricted secret, and the token audit fails CI on any
other use. Merge memory no longer needs the Pollinations key. Its reusable
workflow still accepts the `pollinations_key` secret so that existing satellite
callers keep working.
