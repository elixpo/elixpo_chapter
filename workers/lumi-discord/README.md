# Lumi: Elixpo's Discord bot

Lumi answers slash commands in the Elixpo Discord from a Cloudflare Worker. Discord POSTs each
command to the Worker, so nothing has to stay running. Lumi is read-only: it reads public data
from status.elixpo.com, GitHub and gsoc.elixpo.com and never changes anything.

| Command | Answer |
|---|---|
| `/status` | Health and 24 h uptime of every service on status.elixpo.com |
| `/warmups [project]` | Open, unassigned `warm-up` issues across the org or in one project |
| `/changelog <project>` | The last merged pull requests in a project |
| `/ideas` | The GSoC 2027 project ideas, linked to gsoc.elixpo.com |
| `/links` | Elixpo's important links |
| `/help` | The list above (only you see it) |

The feeds are separate: they post through channel webhooks, not through this Worker.
- `#status` and `#infra-alerts` come from `scripts/lumi_status_watch.py` in elixpo/status.elixpo.
- `#pr-updates` comes from the merge-memory job in this repo.

## Set up once

1. Deploy: push to `main`, which runs `.github/workflows/deploy-lumi.yml`. To deploy by hand, run `npx wrangler deploy` in this folder.
2. Add the secret from the Discord Developer Portal (General Information → Public Key):
   `npx wrangler secret put DISCORD_PUBLIC_KEY`. Optionally add `GITHUB_TOKEN` (a token with no scopes, for a higher rate limit).
3. In the Developer Portal, set **Interactions Endpoint URL** to the Worker URL
   (`https://lumi-discord.<account>.workers.dev`). Discord sends a signed PING, and Lumi must answer it before Discord saves the URL.
4. Register the commands:
   `DISCORD_BOT_TOKEN=... DISCORD_APPLICATION_ID=... node scripts/register-commands.mjs`.

To add a command, add it to `scripts/register-commands.mjs` and to the `switch` in `src/index.ts`, then deploy and register again.

## Tests

Run `npm test` in this folder. It uses Node's built-in test runner, needs Node 22.18 or newer (which runs the TypeScript directly) and installs nothing. The suite in `test/index.test.ts` covers the Ed25519 signature check with a throwaway key pair, the card and button builders, and `/status` with `fetch` mocked, including an upstream 500. No Discord account or keys are needed.
