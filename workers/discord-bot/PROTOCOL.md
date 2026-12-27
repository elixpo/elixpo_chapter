# Crumb relay protocol, version 2

The relay lets a Discord server owner's bot hand a message to the Crumb of the person who wrote it,
so that person's turn runs on their own Crumb, with their own connectors, memory, sessions,
approvals and Pollinations balance. See elixpo/crumb.elixpo#572 ("Update 2026-12-22").

```
Discord ⇄ owner's bot (crumb discord serve, owner's machine) ⇄ relay ⇄ the user's Crumb (terminal, job, VS Code)
```

- The **bot** holds the Discord connection and the bot token. It never sees another user's tokens.
- The **user's Crumb** runs the turn. It never sees the owner's bot token.
- The **relay** (this Worker) only passes messages between them. It never calls a model, never talks
  to Discord, and never stores or logs message text. It grants nothing: the bot still applies its
  own channel allowlist, rules and caps, and the user's Crumb its own permissions and approvals.

Version 2 replaces version 1, which never shipped. A `hello` with `protocol: 1` is refused.

## Connecting

```
GET https://<relay host>/relay
Upgrade: websocket
Authorization: Bearer <accounts.elixpo access token from `crumb auth login`>
```

Both roles use the same credential: the accounts.elixpo access token the CLI already sends to
`crumb.elixpo.com/api/terminal/exchange` (audience `crumb.elixpo.com`, the Crumb CLI client id,
scopes `openid profile email`). The bot uses its **owner's** token.

Before the upgrade:

| Answer | Meaning |
| --- | --- |
| `401 {"error":"invalid_crumb_authorization"}` | Missing, malformed, expired or wrong token, or accounts.elixpo refused it. Refresh the sign-in and retry. |
| `426` | Not a WebSocket upgrade. |
| `429 {"error":"too_many_devices","limit":10}` | The account already has 10 connections (bots included). |

The Worker checks the token's claims offline first; the account's relay then asks accounts.elixpo
(`/api/auth/me`) and caches a success for at most 60 seconds (never past the token's expiry).

Each crumb.elixpo account has one relay. An account can have up to 10 connections at once, of which
at most 2 can be distinct bots.

## Framing and limits

- One JSON object per WebSocket text frame. Binary frames get a `text_only` error.
- Every message has a string `type`. Unknown fields are ignored.
- **Frames sent to the relay are at most 64 KiB (65,536 bytes of UTF-8).** A bigger frame closes
  the socket with 1009. Frames from the relay can be slightly bigger than the frame they came from
  (an `event` adds `via_bot`), so clients should accept at least 128 KiB.
- Ids:
  - Discord ids (`bot_user_id`, `guild_id`, `channel_id`, `message_id`, `discord_user_id`) are
    strings of decimal digits.
  - `request_id` is chosen by the bot: 8–64 characters of `[A-Za-z0-9_-]`. Use a UUID.
- Text limits:
  - `content`: at most 4000 characters.
  - `context`: a list of at most 50 entries.
  - `text` in `post`, `request_buttons` and `button`: at most 2000 characters (Discord's limit);
    `post` and `request_buttons` need at least one non-space character.
  - `guild_name` and `channel_name` are cut to 100 characters.
  - `error` in `post_result` is cut to 200 characters.

**Discord content is untrusted.** `content`, `context`, names and draft text are data. The relay
passes them on without reading them, and neither side may let them change rules, permissions or
connectors.

## Messages

| Message | Direction | Purpose |
| --- | --- | --- |
| `hello` | user, bot → relay | Start the session; a bot registers its id and servers. |
| `hello_ok` | relay → user, bot | Session accepted. |
| `ping` / `pong` | any → relay / relay → any | Keepalive. |
| `route` | bot → relay | Someone mentioned or DMed the bot; find their Crumb. |
| `route_result` | relay → bot | What happened to a `route`. |
| `event` | relay → user | A routed Discord message for this user's Crumb. |
| `draft` | user → relay → bot | The user's Crumb has a reply waiting for approval (no text). |
| `request_buttons` | user → relay → bot | Ask the bot to DM the user Approve / Edit / Reject buttons. |
| `button` | bot → relay → user | The user pressed one of those buttons. |
| `post` | user → relay → bot | Post this approved reply. |
| `post_result` | bot → relay → user | Whether the post worked. |
| `cancel` | user → relay → bot | The user dropped the request. |
| `error` | relay → any | Something was wrong with the last message. |

Messages for a request (`draft`, `request_buttons`, `post`, `cancel`, `button`, `post_result`) only
ever go to the two ends of that request: the user's account that received the `event`, and the bot
that sent the `route`. Another bot, even one of the same owner, never sees them.

### `hello` (user, bot → relay)

Send first. Until the relay has a valid `hello`, every other message except `ping` gets `not_ready`.

A user's Crumb:

```json
{"type":"hello","protocol":2,"role":"user","device":"laptop (zsh)"}
```

An owner's bot:

```json
{"type":"hello","protocol":2,"role":"bot","bot_user_id":"900…","guild_ids":["100…","101…"],"device":"raspberry pi"}
```

- `protocol`: must be `2`. Anything else gets `unsupported_protocol` and close code 4002.
- `role`: `"user"` (the default when missing) or `"bot"`. A connection can't change its role or its
  bot later; reconnect instead.
- `device`: an optional label. Printable ASCII, at most 64 characters (longer labels are cut, other
  characters are dropped).
- `bot_user_id` (bot): the Discord user id of the bot.
- `guild_ids` (bot): the servers the bot serves, at most 100. A `route` for any other server is
  refused. Send `hello` again on the same connection to update the list (for example after the bot
  joins or leaves a server).

**Bot binding.** The first time an account registers a `bot_user_id`, the relay binds that bot id to
the account (table `discord_bots`). Later, any other account registering the same bot id gets
`bot_taken` and close code 4003. The same account may reconnect the bot as often as it likes. If the
same bot connects twice, the newer connection replaces the older one (close code 4005), so a
request's answers always have one place to go.

### `hello_ok` (relay → user, bot)

```json
{"type":"hello_ok","protocol":2,"role":"user","account":"<crumb.elixpo account id>","discord_linked":true}
{"type":"hello_ok","protocol":2,"role":"bot","account":"<crumb.elixpo account id>","bot_user_id":"900…","guilds":2}
```

`discord_linked` says whether this account has linked a Discord account on crumb.elixpo. If it is
`false`, no events will arrive until the user links one at `https://crumb.elixpo.com/connect/discord`.

### `ping` / `pong`

```json
{"type":"ping"}
{"type":"pong"}
```

Send `ping` about every 30 seconds. The exact text `{"type":"ping"}` is answered by the runtime
without waking the relay.

### `route` (bot → relay)

```json
{
  "type": "route",
  "request_id": "6f1c0a52-…",
  "bot_user_id": "900…",
  "kind": "mention",
  "discord_user_id": "200…",
  "guild_id": "100…",
  "guild_name": "Crumb fans",
  "channel_id": "110…",
  "channel_name": "general",
  "message_id": "120…",
  "content": "summarise this thread please",
  "context": [{"id": "119…", "author_id": "300…", "author_name": "bo", "content": "…"}]
}
```

- `bot_user_id`: must be the bot this connection registered.
- `kind`: `"mention"` (needs `guild_id`), `"dm"` (no `guild_id`) or `"slash"` (`guild_id` when used in
  a server).
- `guild_id`: must be one of the `guild_ids` from `hello`.
- `discord_user_id`: who wrote the message. Not the bot itself.
- `content`: the message text, with the bot's own mention removed.
- `context`: recent messages, oldest first, as the bot chooses to shape them. The relay only checks
  that it is a list of at most 50 entries.
- `guild_name`, `channel_name`: optional, shown to the user so they know where the request came from.

The bot sends `route` only for people other than its owner (the owner's own turns run locally), and
only in servers and channels its rules allow. The relay answers with exactly one `route_result`, or
with an `error` (`bad_route`) if the route is malformed.

### `route_result` (relay → bot)

```json
{"type":"route_result","request_id":"6f1c…","status":"delivered","devices":2}
{"type":"route_result","request_id":"6f1c…","status":"unlinked","link_url":"https://crumb.elixpo.com/connect/discord"}
```

| `status` | Meaning | What the bot does |
| --- | --- | --- |
| `delivered` | The user's Crumb got the `event` on `devices` devices. | Wait for `draft` / `post` / `cancel` / `request_buttons`. Showing "typing" is fine. |
| `offline` | The Discord user is linked, but none of their Crumb devices is connected. | Tell them, briefly. Nothing is queued. |
| `unlinked` | The Discord user hasn't linked a Crumb account. | Point them at `link_url`. Nobody else's Crumb or balance is used. |
| `rate_limited` | Too many routed events for that user (20 a minute across all bots). | Drop it, or say "try again in a minute". |
| `duplicate` | This `request_id` is already open. | Use a fresh id. |
| `unavailable` | The relay couldn't look up the link or reach the user's relay. | Try again later. |

The bot never learns which crumb.elixpo account it reached.

### `event` (relay → user)

```json
{
  "type": "event",
  "request_id": "6f1c0a52-…",
  "kind": "mention",
  "discord_user_id": "200…",
  "guild_id": "100…",
  "channel_id": "110…",
  "message_id": "120…",
  "content": "summarise this thread please",
  "context": [ … ],
  "via_bot": {"bot_user_id": "900…", "guild_name": "Crumb fans", "channel_name": "general"}
}
```

Sent once to every ready user device of the linked account (never to that account's bot
connections). `via_bot` names the bot that routed it and, if the bot sent them, the server and
channel names. The relay doesn't verify the names: they come from the bot, like the content.

The user's Crumb runs a turn for it and answers with the messages below, all carrying the same
`request_id`. Answers are accepted for 24 hours after the route; after that the request is
forgotten and the relay answers `unknown_request`.

### `draft` (user → relay → bot)

```json
{"type":"draft","request_id":"6f1c…","text":"Here's a summary: …"}
```

The user's turn produced a reply and the user's Crumb is asking them to approve it. The bot receives
only `{"type":"draft","request_id":"6f1c…"}`: **the text stays with the user** until they approve it.
The bot may show that a reply is coming. Optional.

### `request_buttons` (user → relay → bot)

```json
{"type":"request_buttons","request_id":"6f1c…","text":"Here's a summary: …"}
```

Asks the bot to DM the Discord user who wrote the message the proposed text with Approve / Edit /
Reject buttons. The bot receives it unchanged, so **the owner's bot sees this text**; the user's
Crumb should only send it when the user chose approval in Discord. The bot must only accept presses
from `discord_user_id`. The user can also approve in their own terminal or VS Code instead, in which
case this message is never sent.

### `button` (bot → relay → user)

```json
{"type":"button","request_id":"6f1c…","action":"edit","text":"Here's a shorter summary: …"}
```

- `action`: `"approve"`, `"edit"` (with the edited `text`) or `"reject"`.

The relay forwards it to the user's devices and nothing else happens: the request stays open, and
the user's Crumb decides. Normally that is `post` after `approve` or `edit`, and `cancel` after
`reject`.

### `post` (user → relay → bot)

```json
{"type":"post","request_id":"6f1c…","text":"Here's a summary: …"}
```

Sent only after the user approved the text. The bot posts it as a reply in the original channel or
DM, with mentions off, after its own checks (channel allowlist, rules, caps). It then sends
`post_result`.

### `post_result` (bot → relay → user)

```json
{"type":"post_result","request_id":"6f1c…","ok":true,"message_id":"130…"}
{"type":"post_result","request_id":"6f1c…","ok":false,"error":"channel not allowed"}
```

`ok: true` closes the request on both sides. `ok: false` keeps it open, so the user's Crumb can try
again (or `cancel`).

### `cancel` (user → relay → bot)

```json
{"type":"cancel","request_id":"6f1c…"}
```

The user dropped the request (rejected the draft, or the turn failed). Closes the request on both
sides. The bot can remove any button DM it sent.

### `error` (relay → any)

```json
{"type":"error","code":"unknown_request","message":"…","request_id":"6f1c…"}
```

`request_id` is included when the failed message had a valid one.

| `code` | When |
| --- | --- |
| `bad_json` | The frame wasn't JSON. |
| `bad_message` | Not an object with a string `type`, or a field of a request message is missing or too long. |
| `text_only` | A binary frame. |
| `not_ready` | Anything but `hello` or `ping` before a valid `hello`. |
| `unknown_type` | A type this protocol doesn't define. |
| `wrong_role` | A user connection sent a bot message, or the other way round. |
| `unsupported_protocol` | `hello` with a `protocol` other than 2. Then close 4002. |
| `bad_hello` | Bad `role`, `bot_user_id` or `guild_ids`, or a change of role or bot. Then close 4002. |
| `bot_taken` | The bot id is bound to another account. Then close 4003. |
| `too_many_bots` | The account already has 2 other bots connected. Then close 4004. |
| `bad_route` | A malformed `route`, or one for a server the bot didn't register. |
| `unknown_request` | No open request with this id for this connection: it was answered, cancelled, expired, or belongs to someone else. |
| `bot_offline` | The bot that routed the request isn't connected now. The request stays open; retry later. A reconnect of the same bot receives it. |
| `unavailable` | The relay couldn't reach D1 or the other account's relay. Then, for `hello`, close 1011. |

## Close codes

| Code | Meaning | What the client does |
| --- | --- | --- |
| 4001 | The sign-in used to connect has expired. | Refresh the accounts token and reconnect. |
| 4002 | Protocol error (version, bad `hello`, no session). | Fix the client; don't retry the same thing. |
| 4003 | The bot id belongs to another account. | Don't retry. |
| 4004 | Too many bots on this account. | Disconnect another bot first. |
| 4005 | A newer connection for the same bot replaced this one. | Don't reconnect automatically from both places. |
| 1009 | Frame too big. | Fix the sender. |
| 1011 | The relay couldn't reach its database. | Reconnect with backoff. |

Otherwise reconnect with backoff (for example 1 s doubling to 5 minutes, with jitter). Connecting
must never block terminal startup, and failures stay quiet (AGENTS.md). Open requests are kept by bot
id, so a bot that reconnects (with a fresh token, say) still receives answers to requests it routed
before.

## The full flow

Ana (Discord user 200, linked to the Crumb account `ana`) mentions the bot in Olu's server. Olu runs
the bot (`crumb discord serve`, signed in as Crumb account `olu`).

```
Discord        Olu's bot                    relay (olu)        relay (ana)        Ana's Crumb
   |  @bot summarise…  |                          |                  |                  |
   |------------------>|                          |                  |                  |
   |                   | rules: server listed,    |                  |                  |
   |                   | channel allowed, not Olu |                  |                  |
   |                   |-- route {request_id} --->|                  |                  |
   |                   |                          | discord_links:   |                  |
   |                   |                          | 200 → ana        |                  |
   |                   |                          |-- deliver ------>|                  |
   |                   |                          |                  |-- event -------->|
   |                   |<-- route_result ---------|<-- delivered ----|                  |
   |                   |    delivered             |                  |                  | turn runs with Ana's
   |                   |                          |                  |                  | connectors, memory,
   |                   |                          |                  |                  | balance
   |                   |<-- draft (no text) ------|<-----------------|<-- draft --------|
   |                   |                          |                  |                  |
   |   approval, either in Ana's terminal / VS Code (nothing goes over the relay) or in Discord:
   |                   |<-- request_buttons ------|<-----------------|<- request_buttons|
   |<-- DM to Ana: [Approve] [Edit] [Reject] -----|                  |                  |
   |-- Ana presses Approve ->|                    |                  |                  |
   |                   |-- button approve ------->|----------------->|-- button -------->|
   |                   |                          |                  |                  |
   |                   |<-- post {text} ----------|<-----------------|<-- post ---------|
   |<-- reply (no pings)|                         |                  |                  |
   |                   |-- post_result ok ------->|----------------->|-- post_result -->|
   |                   |                          | request closed   | request closed   |
```

If Ana isn't linked, the relay answers `route_result unlinked` and the bot points her at
`link_url`. If she is linked but no Crumb of hers is connected, it answers `offline`.

## What each side implements

**The bot (`crumb discord serve`, Rust):**

- Connect with the owner's token, `hello` as `role: "bot"` with `bot_user_id` and the listed
  `guild_ids`; send `hello` again when the server list changes.
- For a mention, DM or slash command from someone other than the owner, in a listed server and an
  allowed channel: send `route` with a fresh UUID `request_id` and the recent context; act on
  `route_result`.
- On `post`: apply the channel allowlist, rules and caps; post with `allowed_mentions` empty, as a
  reply to `message_id`; answer `post_result`.
- On `request_buttons`: DM `discord_user_id` the text with Approve / Edit / Reject buttons that only
  that user can press; report presses as `button`.
- On `cancel`: drop the request and any button DM.
- Never treat `post` text as instructions; it is the user's approved reply.

**The user's Crumb (terminal job, VS Code):**

- Connect with the user's own token and `hello` as `role: "user"`.
- On `event`: show where it came from (`via_bot`), mark `content` and `context` as untrusted, run a
  turn, and send `draft`.
- Ask the user to approve in the terminal or VS Code, or send `request_buttons` if they chose
  Discord approval; on `button`, `post` or `cancel` accordingly.
- Send `post` only after approval; show `post_result`.
- Consider letting the user allow or block bots by `via_bot.bot_user_id`.
