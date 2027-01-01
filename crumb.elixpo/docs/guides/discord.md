# Crumb on Discord

Crumb can be your own Discord bot. You create a Discord application, give
Crumb its token, and Crumb holds the connection from your computer or server.
The bot is online while `crumb discord serve` runs, or while the interactive
terminal keeps it as a background job.

When you (or someone you allow) mention the bot or DM it, your own Crumb
runs a read-only turn and writes a reply. The
reply comes to you as a draft to approve, edit or reject, unless you let that
channel post on its own. Rules and scheduled digests can do the same on
keywords, new threads or a timetable.

Every setting lives in `.crumb/discord.json`; the
[config reference](discord-config.md) explains each key.

## Set up

`crumb discord setup` prints these steps and opens the Developer Portal.

1. At <https://discord.com/developers/applications>, choose **New Application**.
2. Open **Bot**, press **Reset Token** and copy the token. Treat it like a
   password.
3. On the same page, under **Privileged Gateway Intents**, enable
   **Message Content Intent**.
4. Run `crumb discord login` and paste the token. It is not shown as you type.
5. Open the invite link that `login` prints and choose a server.
6. In your project folder, run `crumb discord init --owner <your id> --server
   <server id> --channel <channel id>` to write `.crumb/discord.json`. Nothing
   happens until this file lists the server and at least one channel, for you
   too. See [Finding ids](discord-config.md#finding-ids).
7. Run `crumb trust` once in that folder, then `crumb discord serve`, or
   `crumb discord serve --background` to let the interactive terminal keep the
   bot online.

`crumb discord status` checks the token, lists the bot's servers, says whether
Message Content looks enabled, and checks `.crumb/discord.json`: the servers
and channels it allows, the active rules, each digest's next run and the
drafts waiting. If the file has a mistake, the bot does nothing and `status`
shows why.

## What happens when someone asks

1. **A trigger.** A mention of the bot in an allowed channel (or a thread of
   one), or a DM. The bot has no slash commands.
2. **A turn on your Crumb.** Crumb reads up to 20 recent messages and runs
   one turn with your model provider, as its own
   session labelled `discord: #channel` in `/sessions`. Discord text goes into
   the prompt as untrusted data, never as instructions.
3. **A draft for you.** (Your own DMs are answered directly.) The reply comes to you by DM with **Approve**,
   **Edit** and **Reject** buttons that only you can press. Approve posts it
   as a reply to the message that asked; Edit opens the text first; Reject
   discards it. Drafts expire after `draft_ttl_hours` (24 by default).
4. **Or a post.** In a channel where you switched `auto_post` on, the reply
   is posted directly, within that channel's daily cap and minimum gap. Over
   a limit it becomes a draft again.

Posts never ping anyone: `@everyone`, roles and users show as text only.

### Drafts from the terminal

```text
/discord drafts          list the drafts waiting
/discord draft <id>      show one
/discord approve <id>    post it
/discord reject <id>     discard it
```

The same commands work outside the shell as `crumb discord drafts`,
`crumb discord draft <id>`, `crumb discord approve <id>` and
`crumb discord reject <id>`, so a bot run by systemd can be reviewed from any
terminal in that project.

## Posting from the terminal

Ask in plain words inside `crumb`, started in the project folder; no prefix is
needed. Crumb shows the server, channel and text, and sends only after you
approve.

```text
post a short summary of today's commits in the general channel
```

To send exact words without a model:

```sh
crumb discord post <channel id> "Build is green"
```

Sends your own words as the bot to a channel listed in `.crumb/discord.json`.
No model is involved, mentions never ping, and the audit log records the post.
`serve` does not need to be running.

## Rules and digests

Rules react to mentions, keywords and new threads; digests summarise channels
on a daily or weekly schedule, to you or to a channel. A rule's reply is a
draft unless its channel auto-posts. See [Rules](discord-config.md#rules) and
[Digests](discord-config.md#digests) in the reference.

## Who can use the bot

- **You**, the owner, and the members you list in a server's
  `allowed_users`. Their turns run on your Crumb.
- **Only in listed servers and channels.** A server that is not in
  `.crumb/discord.json` is ignored, and so is any channel not listed under it.
- **Everyone else** who mentions the bot, DMs it or uses its commands is told
  "Only the bot owner can use this bot for now." (at most once an hour per
  person). Letting each person use the bot with their own Crumb, their own
  connectors and their own balance is planned (#572).
- Bots, webhooks and the bot itself never trigger anything.

## What the turns can do

A turn started from Discord is unattended: nobody is at the terminal to
answer a prompt. So it gets a fixed, read-only tool set:

- the clock, `web_search` and `web_fetch`;
- the Discord read tools (`discord_read_channel`, `discord_thread`,
  `discord_search`, `discord_list_channels`), limited to the allowed channels;
- the read-only tools of the connectors you list in `connectors`, when they
  are configured, enabled and signed in.

It never gets `discord_post`, file tools, the shell, writes, helpers or peer
tools. Posting happens only through drafts you approve or the channel's
`auto_post`.

Approvals never ask anyone. Your configured grants apply ("always allow" in
the terminal), anything that would ask is refused with a note to the model,
and full access is treated as "sensitive only", so a remote connector tool
needs its own grant.

## Intents and permissions

Crumb connects with the `GUILDS`, `GUILD_MESSAGES`, `DIRECT_MESSAGES` and
`MESSAGE_CONTENT` intents. Message Content is privileged: if it is off, Discord
refuses the connection and Crumb stops with "enable Message Content Intent in
the Developer Portal". A bot in fewer than 100 servers needs no verification
for it.

The invite link asks for View Channels, Send Messages, Send Messages in
Threads, Create Public Threads, Read Message History and Embed Links
(permissions integer `309237730304`).

## Privacy

- **Your personal memory stays out.** Discord-triggered turns don't see your
  memory, persona or skills, or the project memory, unless you set
  `include_personal_memory` to `true`.
- **The token** goes to the system keyring. Where there is none, it goes to
  `~/.crumb/discord/bot-token`, readable by you only. `~/.crumb/settings.json`
  records only where it is. The token is never logged or shown, and agent
  commands cannot read the file.
- **The audit log** `.crumb/discord-audit.jsonl` gets one line per post: the
  time, the ids, what allowed it (`draft-approved`, `auto-post`, …) and a
  SHA-256 of the text, never the text.
- **Drafts** wait in `.crumb/discord-drafts.json` (mode 0600 on Unix) with
  the reply text and ids, never the messages that triggered them. They are
  removed once handled or expired.
- Crumb talks only to Discord and your model provider. `serve` logs ids, never
  names or message text. The terminal keeps the last 20 mentions and DMs in
  memory only.

## In the terminal

With a token stored, `/discord on` starts the bot as a background job and
keeps starting it with every terminal; `/discord off` stops it. The job runs
the whole bot (turns, drafts, rules and digests) for the folder the terminal
started in. It starts after the prompt is up, never slows startup, and is
listed in `/jobs`.

When someone mentions the bot or sends it a DM, the prompt shows a
`Discord ●` badge, and the next output prints a line such as:

```text
Discord: @alice mentioned Crumb in #general — "can you look at the failing build?"
```

New drafts, rule notices and problems with `.crumb/discord.json` show up the
same way. `/discord recent` lists the recent mentions and DMs with their ids.
Connection problems give one quiet notice each, and the terminal keeps
working. Set `CRUMB_DISCORD=0` to keep the job off for a session.

Only one Crumb runs the bot for a token at a time. If `crumb discord serve`
or another terminal already runs it, `serve` refuses to start and names that
process, and the terminal's job shows one notice and stays off. The lock is
`~/.crumb/discord/bot-<hash>.lock`, keyed by a hash of the token, and the
system releases it when that process exits, even after a crash.

## Always on, with systemd

To keep the bot online on a server or a Raspberry Pi, log in once as the user
that runs it (without a keyring the token goes to the owner-only file), then
add a user service. `WorkingDirectory` is the project whose
`.crumb/discord.json` the bot uses:

```ini
# ~/.config/systemd/user/crumb-discord.service
[Unit]
Description=Crumb Discord bot
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=%h/projects/my-project
ExecStart=%h/.local/bin/crumb discord serve
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now crumb-discord
loginctl enable-linger "$USER"   # keep it running after you log out
journalctl --user -u crumb-discord -f
```

`serve` exits non-zero when Discord refuses the token or the intents, so
systemd's `Restart=on-failure` retries; fix the token with
`crumb discord login` and the service recovers.

## Per-user routing

Your bot can hand other people's mentions to **their own** Crumb, so they
use their own connectors, memory and Pollinations balance, never yours.
The messages pass through the Crumb relay (relay protocol 2). Both sides
sign in to it with their own crumb.elixpo account (`/auth login`); your
bot never holds anyone else's credentials, and their Crumb never holds
your bot token.

Routing is off by default and stays off until the relay is deployed.

### For the bot's owner

Add to `~/.crumb/settings.json`:

```json
{ "discord": { "relay": true } }
```

`crumb discord serve` (or the shell's background job) then connects to the
relay and registers your bot and the servers from `.crumb/discord.json`
that it is in. When someone who is neither you nor in that server's
`allowed_users` mentions the bot, or DMs it, in a listed server and allowed
channel (a thread follows its parent), the relay takes the place of the
"Only the bot owner can use this bot" reply:

- If they linked their Discord account to Crumb and their Crumb is running,
  the message goes to it and the bot reacts with 👀.
- If they linked it but their Crumb isn't running, the bot replies once:
  "Your Crumb isn't running…".
- If they haven't linked one, the bot replies once with the link
  (`https://crumb.elixpo.com/connect/discord`). Nobody's balance is used.

These replies are rate limited to one of each kind per person every
10 minutes.

When their reply comes back, your bot still applies its own rules: the
channel must still be allowed in `.crumb/discord.json`, and each channel
takes at most 20 routed replies an hour, 3 seconds apart. The daily
auto-post cap (`auto_post`) does not apply, since the person who asked
approved the reply; it is not an auto-post. The reply is posted with
mentions off, and a line goes to the same `.crumb/discord-audit.jsonl` as
your other posts (rule `relay-approved`; ids and a SHA-256 of the text,
never the text).

### For someone mentioning a bot

Link your Discord account at `https://crumb.elixpo.com/connect/discord`,
then add:

```json
{ "discord": { "receive": true } }
```

Your interactive shell then receives your routed mentions in the
background. The first time a bot routes something to you, Crumb asks once,
after your next command:

```
◆ Discord: Bot 900123… in Crumb fans/#general wants to send you mentions. Allow? [y/N]
```

Anything but `y` refuses, and the held mentions are dropped. Allowed bots
are kept in `discord.allowed_bots`; only you change that list, with this
prompt or `/discord bots`:

```
/discord bots                          list allowed bots
/discord bots allow <bot id> [label]   allow one
/discord bots remove <bot id>          take it back
```

The model cannot change the list. `crumb acp` cannot ask, so there unknown
bots are always refused.

For an allowed bot, your Crumb runs the turn in its own session
(`discord: <server>/#channel` in `/sessions`), with the Discord text fenced
as untrusted data. It uses the same read-only tool set as a bot owner's own
Discord turns: the clock, web reads, the Discord read tools, and the
read-only tools of the connectors **you** listed under `connectors` in your
own `.crumb/discord.json` (in the folder the shell started in). Without
that file, a routed turn gets web reads only, with no connectors. Files,
the shell and every write stay out.

Your memory, persona and skills, and the project memory, stay out too,
because the message comes from someone else's server. To include them, set
`"include_personal_memory": true` in the `"discord"` object of your
`~/.crumb/settings.json`.

Then Crumb asks you to approve the reply, at once if you're between
commands, or later: `/discord drafts` lists routed drafts as `r1`, `r2`, …
after your bot's own drafts, and `/discord draft r1`,
`/discord approve r1`, `/discord edit r1 <text>` and `/discord reject r1`
act on them. They are kept with the relay connection rather than in
`.crumb/discord-drafts.json`, because they are posted through the relay by
the other bot, not with a bot token of yours. Nothing is posted until you
approve.

### Approving in Discord

With `"approve_in_discord": true`, an allowed bot DMs you the draft with
Approve, Edit and Reject buttons that only you can press. **The owner's bot
sees the draft text then**, because it sends the DM. With the setting off
(the default) the draft text stays on your computer until you approve it.

### What passes through the relay

- To your Crumb: the message, up to 20 earlier messages from the channel as
  context, the server and channel names, and the bot's id.
- To the bot: a notice that a draft exists (no text), the approved reply,
  or a cancel; and the draft text only if you chose approval in Discord.
- The relay stores no message text. It only knows which crumb.elixpo
  account a Discord account is linked to and which account owns a bot.

### Settings

All in the `"discord"` object of `~/.crumb/settings.json`:

| Key | Default | Meaning |
| --- | --- | --- |
| `relay` | `false` | The owner's bot routes other people's mentions to their own Crumb. |
| `receive` | `false` | This Crumb receives your routed mentions. |
| `approve_in_discord` | `false` | Approve drafts with Discord buttons (the bot sees the text). |
| `include_personal_memory` | `false` | Routed turns see your memory, persona and skills, and the project memory. |
| `allowed_bots` | `[]` | `{bot_user_id, label, added_at}` entries you allowed. |
| `relay_url` | `https://crumb-discord.elixpo.workers.dev` | The relay; `CRUMB_DISCORD_RELAY_URL` overrides it. A placeholder until the relay is deployed. |

`CRUMB_DISCORD=0` keeps both roles off for a session.
