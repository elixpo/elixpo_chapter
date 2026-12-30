# Code sessions and Python

Both run in a rented Linux sandbox (E2B, through Pollinations). They are off until `SANDBOXES=on`.

| | Python in a chat | Code session (`/code`) |
|---|---|---|
| Runs | The `run_python` tool | [Crumb](https://github.com/elixpo/crumb.elixpo), one process for each request |
| Internet | None | Our model gateway, GitHub and the package registries in `allowedHosts` |
| Kept | While the chat is in use | Paused between requests, until the session is deleted or gives way to newer ones |
| Code | `src/lib/agent/python.ts` | `src/lib/code/` |

## A request

1. `POST /api/code` or `/api/code/<id>/messages` checks the plan and the credits and adds a `code_turns` row.
2. `codeTurn` in `src/lib/code/turn.ts` opens the sandbox, gets the project and Crumb, and starts Crumb as a detached process. Its events go to a file in the sandbox.
3. A room (`src/lib/code/rooms.ts`) reads that file and passes the events on. In production this is the Durable Object `code:<id>`, which works in rounds of up to 8 minutes.
4. At the end the changes are read with Git, the sandbox is paused, and the row gets its result.

The file and the row hold everything. After a deploy, a crash or a closed page, the next round reads from the stored position. Each round opens with all parts so far, so nothing is lost or shown twice. `/api/cron/sandboxes` goes on with a request nobody has worked on for 2 minutes.

Crumb is pinned by version and hash in `src/lib/code/scripts.ts`. Change both together. It runs with `--approvals full-access`, because nobody can answer its questions in this mode.

If a sandbox is lost, the session ends. Its last saved changes can still be downloaded.

## The model gateway

`/api/crumb/v1` speaks the OpenAI chat format. Crumb gets a random token for one request instead of our key. The token is stored hashed, ends with the request, and fits one person, one session, the allowed models and a credit limit. Each call is charged to the person.

`gateway_tokens` rows do not have to belong to a sandbox, so a Crumb on someone's own computer could use the same gateway later. That sign-in does not exist yet.

## GitHub

- Public repositories need no account. Crumb's sandbox clones them.
- For private ones and pull requests a person adds a fine-grained token with Contents and Pull requests. It is stored encrypted with the connector key.
- The token stays in the Worker. A private repository is fetched there and sent in as an archive. A pull request is made with GitHub's API, after the person confirms the title and text.
- A push never forces, and takes up to 300 files and 10 MB.

## Cost and limits

Sandbox time is charged in steps while the sandbox is open, as `sandbox` rows in `usage_ledger`. Model calls are charged as usual. Limits for each plan are under `sandbox` in `src/lib/billing/plans.ts`. All people together share 8 running sandboxes; the longest idle one is paused to make room.

`/api/cron/sandboxes` runs every 5 minutes. It ends sandboxes that no row knows, and those left open by a failure.

## Local use

`npm run dev` has no cron, and a sandbox cannot reach `localhost`. Code sessions need a public `APP_URL`. The tests use a stand-in that runs the same scripts in a temporary folder (`tests/mock-sandbox.mjs`).

```bash
curl -X POST -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/sandboxes
```
