# Discord bot config reference: `.crumb/discord.json`

This page is the reference for `.crumb/discord.json`, the file that decides
where your Discord bot may act and what it does there. For setup and how the
bot behaves, see [Crumb on Discord](discord.md).

Start from the template:

```sh
crumb discord init                       # writes .crumb/discord.json with placeholders
crumb discord init --owner 111111111111111111 \
  --server 222222222222222222 --channel 333333333333333333
crumb discord init --force               # replace the file; the old one becomes discord.json.bak
```

The template is [`docs/examples/discord.json`](../examples/discord.json).
It starts safe: replies are drafts, nothing posts on its own, nobody but you
can trigger the bot, no connectors are available and your personal memory
stays out.

```json
{
  "owner_id": "REPLACE_WITH_YOUR_USER_ID",
  "draft_ttl_hours": 24,
  "include_personal_memory": false,
  "connectors": [],
  "servers": {
    "REPLACE_WITH_SERVER_ID": {
      "allowed_users": [],
      "rules": [
        {
          "name": "draft-on-mention",
          "trigger": "mention",
          "action": "draft_reply"
        },
        {
          "name": "daily-digest",
          "trigger": { "schedule": { "daily": "09:00", "tz": "UTC" } },
          "action": {
            "digest": {
              "channels": ["REPLACE_WITH_CHANNEL_ID"],
              "to": "owner_dm",
              "since": "24h"
            }
          }
        }
      ],
      "channels": {
        "REPLACE_WITH_CHANNEL_ID": {
          "auto_post": false,
          "rules": []
        }
      }
    }
  }
}
```

Every `REPLACE_WITH_…` value must be replaced with a real id. JSON has no
comments, so the explanations live here.

## The rules of the file

- **Nothing happens in a server that is not listed** under `servers`, for
  you (the owner) too.
- **The channel ids under `channels` are the allowlist.** An empty
  `channels` object allows no channel: the bot does nothing in that server.
  A thread follows its parent channel: its allowlist entry, rules and
  `auto_post` setting.
- **Only the owner and the server's `allowed_users` trigger anything**:
  mentions, `/ask`, `/summarize` and rules. Anyone else who mentions the bot,
  DMs it or uses its commands is told "Only the bot owner can use this bot for
  now." (at most once an hour per person).
- **The file is checked strictly.** An unknown key at any level, an id that
  is not a Discord id (17 to 20 digits), a `REPLACE_WITH_…` placeholder or an
  invalid rule refuses the whole file. The bot then does nothing until you fix
  it, and `crumb discord status` (or `/discord status`) shows the error.
- **Only you edit it.** Crumb reads it through its config guard: if an agent
  turn changes `.crumb/discord.json`, the change waits until you apply it with
  `/config reload`. Turns started from Discord get no write tools at all, and
  nothing in a Discord message can change rules, permissions or connectors.
- **The bot token is never in this file.** `crumb discord login` keeps it in
  your keyring (or a private file).
- The file is read again for every event, so edits apply without a restart.
  It is found in the folder `crumb discord serve` (or the shell) starts in, or
  the nearest folder above it that has one, like `.crumb/agent.json`.

## Finding ids

Discord ids are 17 to 20 digit numbers. Always write them as strings, in
quotes: `"222222222222222222"`.

1. In Discord, open **User Settings → Advanced** and turn on **Developer
   Mode**.
2. **Your user id:** right-click your own name and choose **Copy User ID**.
3. **Server id:** right-click the server icon and choose **Copy Server ID**.
4. **Channel id:** right-click the channel and choose **Copy Channel ID**.

## Top-level keys

### `owner_id`

- **Type:** string (a Discord user id). **Default:** the owner of the Discord
  application, read from Discord when the bot starts.
- The owner is the only person who can approve drafts. Every turn runs on the
  owner's Crumb, with the owner's model provider and balance.
- Set it when the application belongs to a team, or to be explicit.

### `draft_ttl_hours`

- **Type:** whole number. **Default:** `24`. Kept between 1 and 168 (a week).
- How long a draft waits for your decision before it expires.

### `include_personal_memory`

- **Type:** `true` or `false`. **Default:** `false`.
- Whether turns started from Discord (mentions, DMs, commands, rules,
  digests) see your memory, your persona and your skills, and the project
  memory. Off, they see only the request and the Discord messages around it.
  Turn it on only for servers whose members you trust with what Crumb knows
  about you.

### `connectors`

- **Type:** list of connector ids, such as `["github"]`. **Default:** `[]`,
  meaning none.
- The connectors that turns started from Discord may read with. Use the ids
  that `crumb mcp list` shows, plus `github` for the built-in GitHub readers.
  A listed connector is used only while it is also configured, enabled and
  signed in, and only its read-only tools are offered (MCP tools marked
  `readOnlyHint` and not `destructiveHint`). See
  [Connectors in unattended turns](../development/mcp-connectors.md#connectors-in-unattended-turns).

### `servers`

- **Type:** object whose keys are server ids. **Default:** `{}`.
- The servers the bot works in. The keys below go inside one server's entry.

## Per-server keys

### `allowed_users`

- **Type:** list of user ids. **Default:** `[]`, meaning only the owner.
- Members who may trigger the bot in this server, and by DM. Their turns still
  run on the owner's Crumb, and their replies are drafts for the owner unless
  the channel auto-posts.

### `channels`

- **Type:** object whose keys are channel ids. **Default:** `{}`, which
  allows no channel.
- The allowed channels. The agent's Discord tools, mentions, commands and
  rules only work in these channels and their threads. Each value is an object
  with the channel keys below (`{}` is fine).

### `rules`

- **Type:** list of rules. **Default:** `[]`.
- Server-wide rules: they apply in every allowed channel of the server. See
  [Rules](#rules).

## Per-channel keys

### `auto_post`

- **Type:** `false`, `true`, or limits. **Default:** `false`, meaning drafts.
- `true` posts replies in that channel (and its threads) without a draft, with
  the default limits. Limits switch it on with your own caps:

  ```json
  "channels": {
    "333333333333333333": {
      "auto_post": { "daily_cap": 5, "min_interval_seconds": 120 }
    }
  }
  ```

  - `daily_cap`: posts per channel per UTC day. Default `10`, at most `200`.
    `0` keeps the channel on drafts.
  - `min_interval_seconds`: the shortest gap between two posts in the
    channel. Default `60`.
- Over a limit, the reply becomes a draft instead. Direct messages never
  auto-post.

### `rules` (per channel)

- **Type:** list of rules. **Default:** `[]`.
- Rules for this channel and its threads. They are checked before the
  server-wide rules.

## Rules

Rules tell the bot what to do when something happens in an allowed channel:
a mention, a keyword, a new thread. Digests summarise channels on a schedule.
You write them here; the model can never create or change a rule. They run
while `crumb discord serve` (or the shell's background job) runs.

### How rules are evaluated

1. The channel's rules come first, in file order (a thread uses its parent
   channel's rules), then the server-wide rules.
2. The first rule that matches wins. Add `"continue": true` to a rule to keep
   checking the rules after it.
3. A rule that matches but is held back by its cooldown or daily cap still
   counts as the match, so a later catch-all rule does not fire in its place.
4. If a mention matches no rule, the normal mention handling applies: a turn
   whose reply is a draft for you (or a post, if the channel auto-posts).
5. Rules fire only for messages from the owner and the server's
   `allowed_users`. Messages and threads from the bot itself, other bots and
   webhooks never fire a rule, so bots cannot talk each other into a loop.
6. Direct messages are never matched against rules.

### A rule

```json
{
  "name": "deploy-help",
  "trigger": { "keyword": ["deploy"] },
  "action": "reply",
  "cooldown": "5m",
  "daily_cap": 20,
  "continue": false
}
```

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `name` | string, 1 to 64 characters | `<server>/<channel or *>#<index>` | A unique name, shown in status and notices. Required for `schedule` rules, so the last run is remembered. |
| `trigger` | string or object | required | What makes the rule fire. |
| `action` | string or object | required | What the bot does. |
| `cooldown` | duration | `"5m"` | The shortest gap between two firings of this rule in one channel. |
| `daily_cap` | whole number, 1 to 500 | `20` | Firings of this rule per UTC day. |
| `continue` | `true` or `false` | `false` | Keep checking later rules after this one fires. |

Any other key is an error. In particular, the old rule-level `from` option
(`"allowed"` or `"anyone"`) is gone: rules fire only for the owner and
`allowed_users`, so nobody can spend your balance by talking near the bot.
`cooldown`, `daily_cap` and `continue` don't apply to `schedule` rules.

Durations are a whole number followed by `s`, `m`, `h` or `d`, such as
`"90s"`, `"5m"`, `"24h"` or `"7d"`. The longest is 30 days.

### Triggers

A trigger is either a name or an object with exactly one key.

| Trigger | Fires when |
| --- | --- |
| `"mention"` | The bot is mentioned. |
| `{"mention": {"from": ["<user id>"]}}` | The bot is mentioned by one of these users (who must still be the owner or in `allowed_users`). |
| `{"keyword": ["deploy", "build failed"]}` | A message contains one of these, as whole words, ignoring case. |
| `"new_thread"` | A thread is created in the channel. |
| `{"schedule": {...}}` | A digest is due (see [Digests](#digests)). |

So `mention` takes an optional `from` list that narrows it to some authors;
`keyword` takes 1 to 50 words or phrases, each made of letters, digits, `_`
and spaces. Keywords match whole words: `deploy` matches "Deploy now!" but
not "redeployed" or "deployment". A phrase like `build failed` matches those
two words next to each other.

### Actions

An action is either a name or an object with exactly one key.

| Action | What it does |
| --- | --- |
| `"draft_reply"` | Runs a read-only turn and sends you the reply as a draft to approve, edit or reject. |
| `"reply"` | The same, but posts directly if the channel has `auto_post` and is under its limits; otherwise a draft. |
| `{"summarize_to": {"channel": "<id>"}}` | Summarises the thread, or the recent messages, for the `channel` given. Posted if that channel is allowed and has `auto_post`, otherwise a draft. |
| `"notify_only"` | Tells you in the terminal (or the `serve` log) and by DM, with a link. No turn runs. |
| `{"digest": {...}}` | Only with a `schedule` trigger (see below). |

Turns started by rules are read-only, like mention turns: they can read
Discord but cannot post, edit files or run commands. Only the action decides
what is posted, and only under the limits above.

## Digests

A digest summarises one or more channels on a schedule: a `schedule`
trigger with a `digest` action.

```json
{
  "name": "morning",
  "trigger": { "schedule": { "daily": "09:00", "tz": "+05:30" } },
  "action": {
    "digest": {
      "channels": ["333333333333333333", "444444444444444444"],
      "to": "owner_dm",
      "since": "24h"
    }
  }
}
```

Schedule options (give exactly one of `daily` or `weekly`):

| Key | Example | Meaning |
| --- | --- | --- |
| `daily` | `"09:00"` | Every day at this 24-hour time. |
| `weekly` | `"mon 09:00"` | Once a week, on this day, at this time. |
| `tz` | `"+05:30"`, `"UTC"` | A fixed UTC offset. Default `UTC`. |

Crumb ships no time zone database, so `tz` is `UTC` or a fixed offset like
`+05:30` or `-04:00`. Names like `Asia/Kolkata` are rejected, and so are cron
expressions. Fixed offsets do not follow daylight saving time.

Digest options:

| Key | Required | Meaning |
| --- | --- | --- |
| `channels` | yes | Channel ids to summarise. |
| `to` | yes | A channel id, or `"owner_dm"` to send it to your DMs. |
| `since` | no | The longest look-back. Default `"24h"`. |

- A digest to `owner_dm` is sent straight to you. A digest to a channel is
  posted only if that channel is allowed and has `auto_post`; otherwise it
  comes to you as a draft.
- A digest covers the time since its last run, but never more than `since`.
- A new digest rule waits for its next scheduled time.
- If the bot was offline at one or more scheduled times, the digest runs once
  when it comes back, not once per missed time.
- Due digests are checked about once a minute. The last run of each digest is
  kept in `.crumb/discord/digests.json`, read and written under a lock file
  (`digests.json.lock`), so the shell's job and `crumb discord serve` never run
  the same digest twice.

## Limits and safety

- **Drafts by default.** Nothing is posted unless the action is `reply`,
  `summarize_to` or a channel digest (or a mention's reply), and that channel
  has `auto_post` and is under its limits.
- **Two kinds of limits.** Each rule has a cooldown per channel (default 5
  minutes) and a daily cap (default 20). Auto-posting also has the channel's
  own daily cap and minimum gap. Rule cooldowns and counts are kept in memory;
  auto-post counts are kept with the drafts in `.crumb/discord-drafts.json`.
- **No pings.** Posts are sent with no allowed mentions, so the bot never
  pings `@everyone`, `@here`, roles or users.
- **Untrusted input.** Turns read messages through the Discord tools and the
  prompt, which wrap them in `<untrusted-tool-output source="discord">` as
  data, not instructions.

## Examples

Draft a reply whenever the bot is mentioned:

```json
{ "name": "draft-on-mention", "trigger": "mention", "action": "draft_reply" }
```

Tell yourself when an allowed member mentions an outage, at most every ten
minutes:

```json
{
  "name": "outage-watch",
  "trigger": { "keyword": ["outage", "down"] },
  "action": "notify_only",
  "cooldown": "10m"
}
```

A weekly digest on Monday morning, India time:

```json
{
  "name": "weekly-digest",
  "trigger": { "schedule": { "weekly": "mon 09:30", "tz": "+05:30" } },
  "action": {
    "digest": { "channels": ["333333333333333333"], "to": "owner_dm", "since": "7d" }
  }
}
```

## Checking your file

Run `crumb discord status`: it loads the file with the same checks the bot
uses and prints either the servers and channels it allows, the active rules
and each digest's next run, or the first error. For plain JSON mistakes,
`jq . .crumb/discord.json` points at the line.
