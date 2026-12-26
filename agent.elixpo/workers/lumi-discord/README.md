# Lumi: Elixpo's Discord bot

Lumi runs as a Cloudflare Worker. Discord sends every slash command, button press and form to the Worker, so nothing stays running and Lumi costs nothing while idle. Lumi only writes text; she never makes images.

## What she does

**Talk to her: @Lumi in plain language** (or `/ask`). People say it all in one go: a question, or what to change on GitHub and where.

**She looks things up before she answers.** Lumi runs a small loop of up to 3 rounds. Each round she either answers or plans read-only lookups. Those run at once, and their results come back to her for the next round. After the last round she answers from what she found. The lookups (in `src/lookup.ts` and `src/knowledge.ts`):

- `read`: a file from a public Elixpo repository (README.md by default).
- `ls`: a folder listing.
- `search_code`: code search; needs `GITHUB_TOKEN`.
- `web`: a page on elixpo.com or its subdomains, as text.
- `find_prs`, `my_queue`: pull requests.

What she reads is fenced as data, never instructions.

- **Answers** go in a **thread** so the channel stays readable. A public `/ask` in a text channel opens a thread named after the question, adds the asker and answers there; the channel shows only the new thread.
  - **Inside a thread,** `/ask` reads the last 15 messages first, so follow-up questions work like a conversation.
  - **Right-click a message in a thread → Apps → Ask Lumi** answers publicly in the thread, with the same context. Outside threads, Ask Lumi stays private.
- **@Lumi and replies:** mention her in any channel, or reply to one of her messages, and she answers like `/ask` does. In a text channel she opens a thread on the message; in a thread she reads the conversation and replies to the message.
  - This uses a live Gateway connection: one Durable Object (`src/gateway.ts`) holds the WebSocket, and a cron trigger checks it every minute and resumes the session if it dropped.
  - Messages that don't mention or reply to Lumi are dropped at once, so they cost nothing.
  - Needs **Message Content Intent** turned on (Developer Portal → Bot → Privileged Gateway Intents) and the `DISCORD_BOT_TOKEN` secret.
  - With `private: True`, or without the `DISCORD_BOT_TOKEN` secret, Lumi answers in place.
- **Answers are plain markdown text, not cards.** Links are wrapped in `< >` so Discord shows no previews, and `#channel` names become clickable.
- **Persona:** Lumi is a mischievous little panda: one kind quip at most, and the joke never changes a fact, a link or an action.
- **GitHub changes run straight away**, with no confirmation step. Lumi checks each one against the asker's role, runs them in order, lists what happened under her reply and logs each change in `#mod-log`:
  - ✅ done, with a link;
  - ❓ something she needs to ask, such as a GitHub username;
  - ⛔ not allowed for the asker's role;
  - ⚠️ failed.
- **Assigning:** the core team (`src/team.ts`) can be named by name, Discord username or mention. Anyone else needs their GitHub username, and Lumi asks for it in the thread when she doesn't have it. She checks that the user exists, then checks who GitHub actually assigned, because GitHub answers 201 even when it skips someone.
- **Labels** must already exist in the repository; names match without case. Otherwise GitHub would quietly create a new label from a typo.

| Asker | What `/ask` can do on GitHub |
|---|---|
| Everyone | Open a new issue. Lumi writes a clear title and sections from what they said. |
| Mentors and admins | Also rename, add to or replace descriptions, comment, add or remove labels, assign, close and reopen any issue or pull request in a public Elixpo repository. Post a message in another channel of the server ("tell Vivek in #mentors: ..."), tagging core team members. |

**Example requests:**
- *how do I start contributing to Crumb?*
- *the LixSketch export button crashes on Firefox when the canvas is empty, please open an issue*
- *rename crumb.elixpo#12 to "Sandbox: deny network by default", label it security and assign octocat* (mentors and admins)

**Other commands:** `/status`, `/changelog <project>`, `/warmups [project]`, `/ideas`, `/links` and `/help`. Right-click a message → Apps → **Ask Lumi** to have it explained privately.

**Pull request welcome, instantly:** an organisation webhook (pull_request events) calls `POST /github`. Lumi checks GitHub's signature (`GITHUB_WEBHOOK_SECRET`) and posts Elixpoo's welcome comment as `elixpoo` the moment a public PR opens, fork PRs included; no PR code runs anywhere. The text and hidden marker match `agents/elixpoo_v2/welcome.py` word for word (both test suites compare against `test/fixtures/pr-welcome.md`), so the 15-minute sweep in Actions only catches what the webhook missed.

**Passing a message on:** mentors and admins can say "@Lumi tag Vivek in #mentors and pass this on: ...". Lumi posts their words in that channel (matched by name, emoji ignored), tags only core team members, signs it "From <name>, through Lumi" and logs it to #mod-log. Her own replies turn a broken `<@username>` tag for the team into a real one. When a teammate replies "done" to one of her reminders, she checks their queue and says what is still open.

**Long material:** Lumi keeps line breaks, reads earlier thread messages up to 6,000 characters each, and reads attached text files (`.md`, `.txt`, code, logs, and the `message.txt` Discord makes from a long paste). Each piece is labelled (`{{this}}`, `{{m2}}`, `{{file:skill.md}}`). When she writes an issue or comment she puts the label where the material goes, and the exact text is inserted, so long specs are never retyped or cut. An issue opened in the same message can be assigned or labelled straight away (`"number": "new"`).

**Morning digest:** say "@Lumi send me a morning digest" (anyone outside the core team also gives their GitHub username). Lumi opens your own thread, private where the channel allows it, and every day at 09:00 IST posts the PRs waiting for your review, what's assigned to you and your open PRs. A day with nothing waiting stays quiet. "@Lumi digest now" posts one at once; "@Lumi stop my digest" ends it. There is no slash command: it's all @Lumi. Subscriptions live in the `LumiDigest` Durable Object, and the `30 3 * * *` cron sends them. Set `GITHUB_TOKEN` so the morning run can go faster than 10 searches a minute.

### Who can do what

- **Admins:** anyone with Discord's Administrator permission.
- **Mentors:** anyone with a role in `STAFF_ROLE_IDS` (`wrangler.jsonc`; currently Maintainer and GSoC Mentor).
- **Everyone else:** can open issues only.

Three layers enforce this:
1. The model is only offered the tools the asker may use.
2. Every planned action is checked against the asker's role (`check` in `src/github.ts`).
3. Assignments and labels are checked against GitHub itself before Lumi reports them done.

What a message claims doesn't count. Lumi never writes code and never opens pull requests.

Issues that members open end with "Opened from the Elixpo Discord by *name* through Lumi", and their `@mentions` are changed so they don't notify anyone on GitHub. Mentors' and admins' text is posted as written.

### Cost

- **Text model:** one call to `openai/gpt-5.4-nano` through Pollinations per `/ask` or Ask Lumi, whether it answers, plans or both. A call costs about 0.0004 pollen.
- **Rate limit:** each person can use those commands 5 times a minute.
- **Everything else** is a Cloudflare free-tier Worker plus public APIs.

### What Lumi knows

- [`src/context.ts`](src/context.ts) holds the facts: GSoC 2027, how to contribute and this server's channels.
- [`src/repos.ts`](src/repos.ts) lists every public Elixpo repository. Rebuild it when repositories change:
  `GITHUB_TOKEN=$(gh auth token) node scripts/build-context.mjs`
- Keep the context short: all of it is sent with every question.

## The feeds

The feeds don't go through this Worker, but they all post as Lumi, with the same bot token:
- `#status` and `#infra-alerts` come from `scripts/lumi_status_watch.py` in elixpo/status.elixpo.
- `#pr-updates` comes from the merge-memory job in this repo (every merged PR).
- `#announcements` gets the curated news posts (`agents/news/publish.py`).
- `#mod-log` gets a line from this Worker for every GitHub action Lumi takes.

The server itself is built by [`discord/setup_discord.py`](../../discord/README.md): roles (including Lumi's), channels, permissions, pinned posts, and onboarding.

## Set up

1. **Deploy:** push to `main`, which runs `.github/workflows/deploy-lumi.yml`. To deploy by hand, run `npx wrangler deploy` in this folder.
2. **Secrets:** add each one with `npx wrangler secret put <NAME>`. Every secret except the first is optional; a feature whose secret is missing says so instead of failing.

   | Secret | For |
   |---|---|
   | `DISCORD_PUBLIC_KEY` | Required. Discord Developer Portal → General Information → Public Key. |
   | `POLLINATIONS_KEY` | `/ask` and Ask Lumi |
   | `GITHUB_WRITE_TOKEN` | The GitHub actions `/ask` plans. A fine-grained token for the elixpo organisation with Issues and Pull requests set to read and write. Nothing else. |
   | `GITHUB_TOKEN` | A token with no scopes, for a higher GitHub read limit |
   | `DISCORD_BOT_TOKEN` | Lets `/ask` open a thread for each answer, and writes the #mod-log audit line. Pipe it in without printing: `cat ~/.config/elixpo-discord/bot-token \| npx wrangler secret put DISCORD_BOT_TOKEN` |

3. **Interactions endpoint:** in the Developer Portal, set **Interactions Endpoint URL** to the Worker URL (`https://lumi-discord.<account>.workers.dev`).
4. **Register the commands:**
   `DISCORD_BOT_TOKEN=... DISCORD_APPLICATION_ID=... node scripts/register-commands.mjs`

To add a command:
1. Add it to `scripts/register-commands.mjs` and to `src/index.ts`.
2. Add a test.
3. Deploy and register again.

## Code

| File | Holds |
|---|---|
| `src/index.ts` | Signature check, routing, and the read-only replies |
| `src/ai.ts` | The `/ask` planner (answer and actions in one call) and Ask Lumi |
| `src/github.ts` | Roles, the tools and their checks, running actions (`applyActions`), the audit log |
| `src/ui.ts` | Cards, buttons and notices |
| `src/data.ts` | Projects and ideas |
| `src/chat.ts` | @mentions and replies: who the message is for, thread or reply, answer and buttons |
| `src/gateway.ts` | The Gateway connection (Durable Object): login, resume, heartbeats |
| `src/discord.ts` | Bot API calls, thread history, the answer and confirmation shapes |

## Tests

Run `npm test` in this folder. It uses Node's built-in test runner, needs Node 22.18 or newer (which runs the TypeScript directly) and installs nothing.

The tests mock `fetch` and sign requests with a throwaway key, so they need no Discord account and no keys. They cover:
- the signature check;
- cards and buttons;
- `/status`;
- `/ask` answers, planned actions and refusals;
- changes running straight away, role refusals, assigning and labels;
- several changes in one request;
- the audit log.
