# Elixpoo v2 secrets and variables

Configure credentials as **Secrets** (organization secrets shared only with participating repositories, or repository secrets where narrower access is preferred) and non-sensitive identifiers as **Actions Variables**.

Never expose a solver or fork token (`AGENT_GITHUB_SOLVER_TOKEN`) to v2 workflows; Elixpoo v2 does not create branches, commits, or solving pull requests.

## Secrets (credentials)

Create GitHub personal access tokens from [GitHub Personal Access Tokens (fine-grained)](https://github.com/settings/personal-access-tokens) or [GitHub Tokens (classic)](https://github.com/settings/tokens), and Pollinations API keys from [Pollinations Keys](https://enter.pollinations.ai/keys).

| Name | Minimum access | How to obtain | Used by |
| --- | --- | --- | --- |
| `ELIXPO_POLLINATIONS_API_KEY` | Pollinations text API | Sign in at [enter.pollinations.ai/keys](https://enter.pollinations.ai/keys), create a new API key, and copy the key value. | classification, answers, summaries, reviews, safety |
| `ELIXPOO_GITHUB_AGENTIC_TOKEN` | Metadata (read); Contents (read); Issues (write); Pull requests (write); org Members (read, recommended) | Create a [fine-grained PAT](https://github.com/settings/personal-access-tokens) scoped to participating repositories with those permissions (or a [classic PAT](https://github.com/settings/tokens) with `repo` scope under the bot account). `GITHUB_TOKEN` is also accepted as a fallback by `lib/config.py`. | triage, mentions, requested reviews, title/description edits, review requests, welcomes, merge metadata reads. Members read lets the org-membership check fall back to the API when a payload's `author_association` doesn't show membership, since `@elixpoo` acts only for org members |
| `ELIXPOO_GITHUB_PROJECT_TOKEN` | Organization Projects (read/write); Metadata (read) on participating repos | Create a [fine-grained PAT](https://github.com/settings/personal-access-tokens) with **Projects: read and write** (or a [classic PAT](https://github.com/settings/tokens) with `project` and `read:org` scopes). | Project V2 item/field updates |
| `ELIXPOO_GIST_AGENTIC_TOKEN` | Gists (read/write) | Authenticated as the Gist owner (`elixpoo`), create a [classic PAT](https://github.com/settings/tokens) with only the `gist` scope, or a [fine-grained PAT](https://github.com/settings/personal-access-tokens) with **Account -> Gists: read and write**. | revision-checked merge memory and Discussion cursors |
| `ELIXPOO_GITHUB_DISCUSSIONS_TOKEN` | Metadata (read); Discussions (read/write) on `elixpo/elixpo` | Create a [fine-grained PAT](https://github.com/settings/personal-access-tokens) scoped to `elixpo/elixpo` with Discussions read/write (or a [classic PAT](https://github.com/settings/tokens) with `public_repo` / `repo`). | canonical Discussions workflow |
| `DISCORD_BOT_TOKEN` | Lumi's Discord bot token (the bot has Administrator in the Elixpo server; share it only with participating repositories) | Discord Developer Portal → the Lumi application → Bot → Reset Token. Store it without echoing it, e.g. `gh secret set DISCORD_BOT_TOKEN --org elixpo --visibility selected --repos <list> < ~/.config/elixpo-discord/bot-token`. | merge memory posts each merged PR in `#pr-updates` as Lumi; the news publisher posts in `#announcements` |

Optional service credentials read by `lib/config.py` when running the standalone webhook/worker stack:

| Name | Minimum access | How to obtain | Used by |
| --- | --- | --- | --- |
| `ELIXPO_GITHUB_APP_ID`, `ELIXPO_GITHUB_PRIVATE_KEY` (or `ELIXPO_GITHUB_PRIVATE_KEY_PATH`), `ELIXPO_GITHUB_WEBHOOK_SECRET` | GitHub App installation and webhook verification | Create a GitHub App in developer settings, download its `.pem` key, and set a webhook secret string. | Webhook receiver and GitHub App authentication |
| `ELIXPO_UPSTASH_URL`, `ELIXPO_UPSTASH_TOKEN` | Upstash Redis REST read/write | Create a Redis database in the Upstash console and copy its REST URL and token. | Distributed rate-limit / cache backend |

## Actions variables (identifiers and configuration)

These values are **Actions variables** (not secrets):

| Name | Kind | How to obtain | Used by |
| --- | --- | --- | --- |
| `ELIXPOO_FOLLOWUP_GIST_ID` | Identifier, not a credential (Actions variable) | Signed in as `elixpoo`, run `gh gist create --secret -d "elixpoo followup state" followup.json` (starting with `{}`) and copy the trailing hex ID from the returned Gist URL. | approved Gist selection for merge memory and Discussion cursors |
| `ELIXPOO_CACHE_GIST_ID` | Identifier, not a credential (Actions variable) | Signed in as `elixpoo`, create a secret Gist containing `elixpoo-model-cache.json` (`{"schema_version": 1, "entries": {}}`) via `gh gist create --secret` and copy the trailing hex ID from the URL; see [shared-cache.md](shared-cache.md). | shared TTL cache Gist |
| `ELIXPO_GITHUB_PROJECT_OWNER` | Organization or user login | Copy the owner segment from the Project V2 URL (`https://github.com/orgs/<owner>/projects/<number>`). | Project V2 lookups |
| `ELIXPO_GITHUB_PROJECT_NUMBER` | Non-negative integer | Copy `<number>` from the Project V2 URL (`https://github.com/orgs/<owner>/projects/<number>`). | Project V2 item/field updates |
| `ELIXPO_FOLLOWUP_TTL_DAYS` | Integer (`60`–`360`, default `360`) | Set when overriding the retention window for follow-up Gist entries. | follow-up memory pruning |
| `ELIXPO_GITHUB_CONTROL_REPO` | `owner/repo` string | Set if pointing control-plane lookups at a fork or staging repository. | workflow dispatch / config reads |

Set `ELIXPOO_FOLLOWUP_GIST_ID` (and the other variables above) at the organization level, shared with participating repositories, before moving the `v2` tag: updated merge-memory callers pass it as the `gist_id` input. Keep the legacy `ELIXPOO_FOLLOWUP_GIST_ID` secret until every participating repository has switched to the variable-based caller.

## Run it locally

For local development and CLI scripts, place configuration in `.env.local` at the repository root (`lib/config.py` loads `.env.local` automatically). `.env.local` is listed in `.gitignore` and must stay untracked; never commit real tokens or private Gist IDs.

Example `.env.local` with placeholder values:

```dotenv
# Credentials (Secrets)
ELIXPO_POLLINATIONS_API_KEY=your_pollinations_api_key_here
ELIXPOO_GITHUB_AGENTIC_TOKEN=ghp_your_agentic_token_here
ELIXPOO_GITHUB_PROJECT_TOKEN=ghp_your_project_token_here
ELIXPOO_GIST_AGENTIC_TOKEN=ghp_your_gist_token_here

# Non-secret identifiers & configuration (Actions Variables)
ELIXPOO_FOLLOWUP_GIST_ID=00000000000000000000000000000000
ELIXPOO_CACHE_GIST_ID=00000000000000000000000000000000
ELIXPO_GITHUB_PROJECT_OWNER=elixpo
ELIXPO_GITHUB_PROJECT_NUMBER=1
ELIXPO_FOLLOWUP_TTL_DAYS=360
```
