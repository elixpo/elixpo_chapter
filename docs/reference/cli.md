# Command-line reference

Every `crumb` command that runs from your shell. `crumb --help` (also `-h` or
`crumb help`) prints the short form. Commands that start with `/`, such as
`/jobs`, are typed inside the interactive terminal instead.

Commands act on the current folder: project settings live in `.crumb/agent.json`,
and Crumb creates `.crumb/` when it needs it. A command that fails prints the
reason to standard error and exits with a non-zero status.

| Command | What it does |
|---|---|
| [`crumb`](#crumb) | Start the interactive terminal |
| [`crumb exec`](#crumb-exec) | Run one agent request and exit |
| [`crumb skill`](#crumb-skill) | List, search, install and run skills |
| [`crumb auth`](#crumb-auth) | Sign in, check or sign out |
| [`crumb chat`](#crumb-chat) | Use your chat.elixpo plan: sign in, models, sessions |
| [`crumb acp`](#crumb-acp) | Serve editors over the Agent Client Protocol |
| [`crumb mcp serve`](#crumb-mcp-serve) | Serve Crumb's tools over MCP |
| [`crumb mcp add`, `login`, …](#crumb-mcp-add-login-logout-list-enable-disable-remove) | Add remote MCP servers, sign in, and turn them on or off |
| [`crumb memory serve`](#crumb-memory-serve) | Serve Crumb memory to other agents over MCP |
| [`crumb memory migrate`](#crumb-memory-migrate) | Move old `MEMORY.md` files into the memory store |
| [`crumb memory import`](#crumb-memory-import) | Propose memories from `CLAUDE.md`, `AGENTS.md`, Cursor and Windsurf rules |
| [`crumb provider add`](#crumb-provider-add) | Set up a model that runs on this machine |
| [`crumb connectors detect`](#crumb-connectors-detect) | Recommend Crumb setup for the coding agents on this machine |
| [`crumb discord`](#crumb-discord) | Run Crumb as your own Discord bot |
| [`crumb review export`](#crumb-review-export) | Export edit checkpoints as JSON |
| [`crumb session export`, `import`](#crumb-session-export-import) | Move a session to another machine as one file |
| [`crumb --teleport`](#crumb---teleport) | Continue a chat.elixpo session by id, or import a session file from a file, standard input or an HTTPS link |
| [`crumb session open --vscode`](#crumb-session-open---vscode) | Open a session in VS Code |
| [`crumb completions`](#crumb-completions) | Print a shell completion script |
| [`crumb jobs`](#crumb-jobs) | List and start background jobs |
| [`crumb research`](#crumb-research) | Run an unattended experiment loop |
| [`crumb --version`](#crumb---version) | Print the version |

## `crumb`

Starts the interactive terminal. To continue a saved session:

```bash
crumb --resume <session-id>
```

`--resume=<session-id>` works too, and so does a unique prefix of the id or
the short id `/sessions` shows.

Inside the terminal, `/sessions` lists this folder's sessions, newest first:

```text
◆ Sessions in this folder · 3
  ▸ 86400000  Fix the flaky login test  [latest] [interrupted]
      12 min ago (2026-12-31 14:02) · 7 turns · gpt-5 · 48.2k tokens
    90000000  Add release notes  [running]
      3 h ago (2026-12-31 11:10) · 3 turns · gpt-5 · 4.1k tokens
    00000000  Release prep  [archived]
      2 d ago (2026-12-29 18:45) · 12 turns · gpt-5 · 210.4k tokens
  /resume <id> to continue one · /sessions all for other folders
```

Each row shows the short id, the label or first request, when the session
was last active, its turns, main model and tokens. Badges: `latest` (the most
recent session here), `this window`, `running` (open in another Crumb window
that is still running), `interrupted` (stopped in the middle of a turn) and
`archived`.

- `/resume <id>` resumes one by full id, unique prefix or short id. If its
  last turn never finished, type `continue` or `/continue` to pick it up.
- `/sessions <id>` shows one session in full: workspace, created and last
  active times, turns, models and tokens, and the interrupted request
  (redacted) if there is one.
- `/sessions pick` opens the picker to resume, rename or archive.
- `/sessions all` lists the other folders with sessions.

To pick up after Crumb ended unexpectedly (a crash, a closed terminal, a
power cut):

```bash
crumb --continue
```

It resumes the session the last run in this folder left unfinished and, if a
turn was cut off, runs it again; with nothing left unfinished it resumes the
folder's latest session. Inside the terminal, typing `continue` does the
same. See [crash recovery](../development/agent-foundation.md#crash-recovery).

## `crumb exec`

Runs one request without the interactive terminal and prints the answer. It
calls a model, so it needs a provider.

```bash
crumb exec [--json | --stream-json] [--resume <session-id>] \
  [--model <provider>/<model>] [--attach <file>]... \
  [--approvals always-ask|sensitive-only|full-access] \
  [--max-steps <n>] [--max-seconds <n>] [--max-output-tokens <n>] \
  [--input-format stream-json] [--approval-timeout <secs>] \
  [--state-dir <dir>] [--allow-unconfined] \
  [--trust-workspace-config] [--allow-remote-mcp] [--] <request>
```

```bash
crumb exec -- "fix the failing test in crates/api"
```

`--json` prints one JSON object and `--stream-json` prints one JSON event per
line, flushed after each line. With `--stream-json`, `started` (with
`session_id`, `model` and `protocol`) is always the first line and `result`
(with `outcome`: `completed`, `cancelled`, `limit` or `failed`) is always the
last, also after a failure or Ctrl+C. `crumb exec --help` prints the usage
line. See
[Use it from other agents](../../README.md#use-it-from-other-agents) for the
event types and for pointing a turn at another endpoint, and
[Environment variables](environment.md) for `CRUMB_EXEC_BASE_URL` and related
settings.

| Option | Meaning |
|---|---|
| `--attach <file>` | Send an image (PNG, JPEG, GIF, WebP) or audio (WAV, MP3) file, typed by its content; repeat for any number of files, up to 10 MiB each and 50 MiB in total (or the provider's `max_request_image_bytes`). The model must take that input. |
| `--max-steps <n>` | At most `n` model steps; the last one sums up without tools. |
| `--max-seconds <n>` | Stop after `n` seconds. |
| `--max-output-tokens <n>` | Stop after about `n` output tokens. |
| `--input-format stream-json` | With `--stream-json`: answer approvals and questions, or cancel, on stdin. |
| `--approval-timeout <secs>` | Deny an approval (dismiss a question) left unanswered this long. Default 300. |
| `--state-dir <dir>` | Hosted mode: keep state only in the workspace's `.crumb/` and `dir`, with no keyring and no writes to the home folder. `CRUMB_STATE_DIR` does the same. |
| `--allow-unconfined` | Hosted mode: run shell tools even without an OS sandbox. |
| `--trust-workspace-config` | Run the hooks, MCP servers, checks, status line, harness and optimizers, and use the providers and model routes, that the workspace's config names. See [folder trust](#folder-trust). In hosted mode, without it they are skipped and listed in `notice` events, every model request goes to the launcher's `exec/` provider, and only `CRUMB_EXEC_API_KEY` is read as a credential. |
| `--allow-remote-mcp` | Keep the workspace's remote (HTTP) MCP servers. |

A turn stopped by `--max-seconds` or `--max-output-tokens` ends with
`outcome: limit` and the answer so far, like `--max-steps`.

With `--stream-json`, a `sandbox` event follows `started`:
`{"type":"sandbox","available":bool,"mechanism":"landlock"|"seatbelt"|"none","policy":"confined"|"full_access"|"off"|"unconfined"|"shell_refused"}`.
In hosted mode with no OS sandbox, shell tools are refused (`shell_refused`)
unless the mode is `full-access` or `--allow-unconfined` is given.

With `--input-format stream-json`, Crumb writes
`{"type":"approval_required","id","tool_id","name","risk","title","detail"}`
and `{"type":"question","id","prompt","kind","allow_other","options"}`, and
reads `{"type":"approval","id","decision":"allow_once"|"allow_session"|"deny"}`,
`{"type":"answer","id","answer"}` and `{"type":"cancel"}`. A timeout, a
closed stdin or a malformed line denies; an answer for an id that is not
waiting grants nothing. `allow_session` lasts only for this process. See
[Hosted `crumb exec`](../development/hosted-mode.md) for the full protocol and
the folder rules.

## Folder trust

```bash
crumb trust [<folder>]
crumb trust --list
crumb trust --remove [<folder>]
```

`crumb exec`, `acp`, `mcp serve`, `skill run` and input piped into `crumb` do
not ask about the folder, so a cloned repository cannot use them to start
programs. Until a folder is trusted, these settings in its `.crumb/agent.json`
are not used, and a message on standard error names them:

- hooks, the status line command, checks, the external harness, MCP servers
  and optimizers;
- permissions (the network limits still apply) and `additional_directories`;
- providers, model routes and model packs; the built-in ones are used.

In a folder without `.crumb/agent.json`, the detected post-edit check is off
until the folder is trusted, because it builds the folder's code.

A saved job, a research spec and `.crumb/discord.json` decide what runs and who
can ask for it, so `crumb jobs tick` and `run`, `crumb research run` and
`crumb discord serve` refuse to run until the folder is trusted. Run
`crumb trust` once before starting the bot under a service manager. `/jobs` and
`/research` in the interactive terminal are not affected.

`crumb trust` without a folder trusts the one whose settings apply where you
run it, and records it in `~/.crumb/trusted-folders.json`. Trusting a parent
folder does not trust a project config below it. A launcher that has already
asked its user can set `CRUMB_TRUSTED_WORKSPACE` to that folder's absolute
path, as the VS Code extension and the GitHub Action do. `--trust-workspace-config`
trusts the config for one `crumb exec` run. Hosted mode has
[its own rules](../development/hosted-mode.md).

## `crumb skill`

With no operation, lists loaded and bundled skills:

```bash
crumb skill
```

| Operation | Arguments |
|---|---|
| `search` | `[query]` |
| `inspect` | `<publisher/name>[@version]` |
| `install` | `<publisher/name>[@version] [--scope project\|user]` |
| `enable`, `disable` | `<id>` |
| `run` | `<publisher/name>[@version] -- <task>` |
| `update` | `<publisher/name> [--scope project\|user]` |
| `rollback` | `<publisher/name> [--to <version>] [--scope project\|user]` |
| `remove` | `<publisher/name> [--scope project\|user]` |
| `doctor` | `[--scope project\|user]` |

There is no `list` or `help` operation; either one prints the usage text as an
error.

```bash
crumb skill search test
crumb skill inspect crumb/code-review
crumb skill enable performance-profile
crumb skill doctor --scope project
```

`search` prints matching skills without installing them, and `inspect` shows a
release's version, publisher, data flow and capabilities. `enable` and `disable`
take a bare skill id, as listed by `crumb skill`. `doctor` checks the recorded
installs. `run` needs an installed skill and calls a model:

```bash
crumb skill run crumb/code-review -- "review the last commit"
```

## `crumb auth`

```bash
crumb auth login
crumb auth status
crumb auth logout
```

`login` signs in to your crumb.elixpo account through the browser. `status`
reports what is connected, for example `Not signed in.` `logout` removes the
sign-in and the Pollinations connection from this computer. See
[Authentication](authentication.md).

## `crumb chat`

```bash
crumb chat login [--device-name <name>]
crumb chat status
crumb chat models
crumb chat sessions
crumb chat logout
```

Uses your chat.elixpo plan in Crumb. See
[Use your chat.elixpo plan in Crumb](../guides/chat-elixpo.md).

- `login` signs in with a device code: it prints a link and a code, offers
  to open the link, and waits until you approve on
  `https://chat.elixpo.com/device`. The terminal is labelled "Crumb on
  <OS>", or `--device-name` (at most 60 characters). The token goes to the
  OS keyring, or to `~/.crumb/chat-elixpo/token` (owner-only) without one.
  It then reads your plan and the model list.
- `status` shows your name, plan and credits, and where the token is kept.
- `models` refreshes and lists the `chat/` models, with each one's context
  window and whether it uses tools. Choose one with `/model use chat/<id>`;
  Pollinations stays the default.
- `sessions` lists your code sessions on chat.elixpo, for `crumb --teleport`.
- `logout` ends the token on chat.elixpo and deletes it here, even when
  chat.elixpo cannot be reached.

The token is sent only to `https://chat.elixpo.com`, never logged, and never
visible to the model or to agent commands.

## `crumb acp`

Runs Crumb as an [Agent Client Protocol](https://agentclientprotocol.com) agent
on standard input and output, for editors to start.

```bash
crumb acp [--approvals always-ask|sensitive-only|full-access] [--parent-pid <pid>]
```

`--parent-pid` (or `CRUMB_ACP_PARENT_PID`) names the editor's process, so
`crumb acp` stops when that process ends even if its input pipe stays open.
See [Lifetime and session locks](../guides/editors.md#lifetime-and-session-locks).

See [In your editor](../../README.md#in-your-editor-agent-client-protocol).

## `crumb mcp serve`

Runs an MCP server on standard input and output, so another MCP client can use
Crumb's tools, including `crumb_agent`, which hands a whole task to Crumb. Tool
calls follow the approval settings of the current project.

```bash
crumb mcp serve
```

A client normally starts this itself. See
[Crumb MCP boundary](../development/mcp-boundary.md).

## `crumb memory serve`

Runs an MCP server on standard input and output that gives other agents, such
as Claude Code or Codex, your approved Crumb memory for the current project.
With `--scope propose` they can also suggest entries, which wait for you in
`/memory review`. No client can accept, edit or delete memory.

```bash
crumb memory serve [--scope read|propose] [--project <path>] [--client <name>]
```

See [Share Crumb memory with other agents](../guides/memory-mcp.md).

## `crumb mcp add`, `login`, `logout`, `list`, `enable`, `disable`, `remove`

Manage the project's remote MCP servers and their sign-ins. The same actions
are in the `/mcp` panel inside the terminal.

```bash
crumb mcp add <id> [<url>] [--scope <scope>]...
crumb mcp login <id>
crumb mcp logout <id>
crumb mcp list
crumb mcp enable <id>
crumb mcp disable <id>
crumb mcp remove <id>
```

`add` records the server in `.crumb/agent.json`. These ids need no URL:
`atlassian`, `cloudflare`, `context7`, `github`, `gitlab`, `huggingface`,
`linear`, `neon`, `notion`, `sentry`, `supabase` and `vercel`. Any other
server needs its Streamable HTTP URL. `--scope` replaces the scopes requested
at sign-in.

```bash
crumb mcp add notion
crumb mcp add github --scope repo --scope read:org --scope workflow
crumb mcp add internal https://mcp.example.com/mcp
```

`login` signs in. Most servers open the browser and return to Crumb. GitHub
prints a code and opens `github.com/login/device`; enter the code there and
approve Crumb. It asks for `repo` and `read:org` unless the server was added
with `--scope`. Tokens go to the system keyring, or to owner-only files under
`~/.crumb/mcp-oauth` where there is none, never to `.crumb/agent.json`.

```bash
crumb mcp login notion
crumb mcp login github
```

`logout` deletes the local token, and `list` shows each server, whether it is
enabled and whether it is signed in. `disable` keeps a server and its sign-in
but stops the agent from using it, and `enable` turns it back on; both apply
from the next request. `remove` deletes the server and its token.

```bash
crumb mcp list
crumb mcp disable sentry
crumb mcp remove internal
```

See [MCP connectors](../development/mcp-connectors.md).

## `crumb memory migrate`

Moves the old `MEMORY.md` files (`~/.crumb/memory/MEMORY.md` and the
project's `.crumb/MEMORY.md`) into the memory store in `~/.crumb/memory/`.
Crumb also does this by itself the first time it reads memory, so you only
need this command to run it by hand or to look first.

```bash
crumb memory migrate --dry-run   # show what would move; writes nothing
crumb memory migrate
```

It prints counts for each old file: how many entries move, how many are
refused (they looked like secrets or were invalid; their text is never
shown) and how many are already in the store. The old files are kept and
never changed. Each file is moved once; running the command again reports
`already moved`.

## `crumb memory import`

Reads the instruction files other agents use in the current repository and files each rule,
fact or decision in them as a memory proposal for this project. Nothing becomes active until
you accept it with `/memory review`, and the files are never changed.

```bash
crumb memory import --dry-run                 # counts and summaries; writes nothing
crumb memory import                           # all sources
crumb memory import --from claude             # claude, agents, cursor, windsurf or all
```

Sources: `CLAUDE.md`, `.claude/CLAUDE.md` and Claude Code's auto memory (`claude`); `AGENTS.md`
(`agents`); `.cursor/rules/**/*.mdc` and `.cursorrules` (`cursor`); `.devin/rules/*.md`,
`.windsurf/rules/*.md` and `.windsurfrules` (`windsurf`). It prints counts for each file: how many
items were found, proposed, already in memory, and refused (they looked like secrets or were
over the size limits; their text is never shown). See
[Importing other agents' files](../development/marketplace-and-memory.md#importing-other-agents-files-phase-2)
for how files are split.

## `crumb provider add`

Sets up a local model server as a provider and makes one of its models the
text model.

```bash
crumb provider add <ollama|lmstudio|llamacpp|vllm> [--url <url>] [--model <model>] [--yes]
```

It looks for the server at its default local address, lists its models,
warns about models without tool calling or with less than 16k tokens of
context, and writes `.crumb/agent.json`. It asks before replacing the current
text model unless `--yes` is given. See [Local models](../guides/local-models.md).

## `crumb connectors detect`

Finds the coding agents installed on this machine (Claude Code, Codex, Gemini
CLI, OpenCode, Cursor CLI, Aider and Zed) and prints the Crumb setup
recommended for each: Crumb's memory as an MCP server (coming in v2.5), running
Crumb's turns through the agent, or using Crumb in an ACP editor.

```bash
crumb connectors detect [--open] [--json]
```

Detection looks for each agent's executable on `PATH` and for its config
folder (such as `~/.claude` or `~/.codex`). It does not run the executables,
read any file, or send anything over the network.

| Flag | What it does |
|---|---|
| `--open` | Opens [the connectors page](https://crumb.elixpo.com/connect#your-agents) with the detected agents at the top. Only their ids go into the link, after `#` (for example `#detected=claude,codex`); browsers never send that part to the server. |
| `--json` | Prints the detected agents and their recommendations as JSON. |

The recommendations come from `crumb.elixpo/lib/agent-recommendations.json`,
which the connectors page uses too. See
[Use Crumb with other agents](https://crumb.elixpo.com/docs/other-agents).

## `crumb discord`

Runs Crumb as your own Discord bot. You create the Discord application and
Crumb holds the connection; nothing is hosted for you. See
[Crumb on Discord](../guides/discord.md) and the
[`.crumb/discord.json` reference](../guides/discord-config.md).

```bash
crumb discord setup
crumb discord login
crumb discord logout
crumb discord status
crumb discord init [--force] [--owner ID] [--server ID] [--channel ID]
crumb discord serve [--background]
crumb discord drafts
crumb discord draft ID
crumb discord approve ID
crumb discord post CHANNEL_ID TEXT
crumb discord reject ID
```

- `setup` walks through creating the application, its token, the Message
  Content intent and the invite, and opens the Developer Portal.
- `login` asks for the bot token without showing it (or reads it from
  standard input), checks it with Discord, stores it in the system keyring (or
  `~/.crumb/discord/bot-token`, mode 0600, where there is no keyring) and
  prints the invite link. `logout` removes the token.
- `status` shows whether a token is stored and valid, the bot's servers,
  whether Message Content looks enabled, and the state of
  `.crumb/discord.json`: what it allows, the active rules, each digest's next
  run and the drafts waiting, or the error that keeps the bot idle.
- `init` writes a starter `.crumb/discord.json` in the current folder from the
  template. `--owner`, `--server` and `--channel` fill in the ids (17 to 20
  digits); `--force` replaces an existing file and keeps it as
  `discord.json.bak`.
- `serve` runs the bot in the foreground for the current folder's project:
  mentions, DMs, draft buttons, rules and digests. It
  logs ids only, never message text. Ctrl+C stops it. It exits non-zero when
  Discord refuses the token or the intents. `serve --background` instead lets
  the interactive terminal run the bot as a background job each time it
  starts.
- `drafts` lists the drafts waiting for you, `draft ID` shows one,
  `approve ID` posts it and `reject ID` discards it.

Inside the terminal:

```text
/discord [status|on|off|recent|drafts|draft ID|approve ID|reject ID]
```

`/discord` (or `/discord status`) shows the same status plus the background
job. `/discord on` and `/discord off` start and stop the job (and set
`discord.autostart` in `~/.crumb/settings.json`). `/discord recent` lists the
last mentions and DMs. The draft commands work as above.
`CRUMB_DISCORD=0` keeps the job off for one session.

## `crumb review export`

Prints the current project's edit checkpoints as JSON, for automation.

```bash
crumb review export all
crumb review export <id>
```

With no checkpoints, `all` prints `[]`. An unknown id fails with
`checkpoint <id> does not exist`.

## `crumb session export`, `import`

Moves one agent session between machines, for example from a chat.elixpo
sandbox to your terminal. Run both in the project folder.

```bash
crumb session export <id> [-o <file>|-] [--force]
crumb session import <file> [--keep-id]
```

`export` writes `crumb-session-<id>.json` in the current folder, or the file
given with `-o`, readable only by you. It refuses to replace an existing file
unless you pass `--force`. `-o -` prints the file instead. The file holds the
redacted conversation, the session journal, the task list, the label, the model,
and the git branch and commit. Secrets are redacted again on the way out, the
folder's absolute path becomes `.` and your home folder becomes `~`. Keys,
tokens, settings, attachments and background jobs are left out.

`import` checks the format and version, refuses files over 32 MiB, and adds the
session to the current folder under a new id. With `--keep-id` it keeps the
file's id, and fails if a session with that id exists. It never replaces a
session. It prints the new id:

```text
◆ Imported crumb-session-crumb-4121-1766400000000.json as session crumb-9930-1766486400000
  Continue with: crumb --resume crumb-9930-1766486400000
  Inside Crumb: /session resume crumb-9930-1766486400000
```

The file is treated as data. Importing it cannot change permissions, settings,
hooks or tools; the session takes this folder's mode setting, not the file's.
The conversation does become the agent's context when you resume, so only
import files you trust as you would a pasted conversation. The format is in
[Session files](session-file.md).

## `crumb --teleport`

Imports a session into the current folder and continues it straight away,
as `crumb session import <file>` followed by `crumb --resume <new id>`
would.

```bash
crumb --teleport s1a2b3
crumb --teleport crumb-session-crumb-4121-1766400000000.json
crumb --teleport - < session.json
crumb --teleport https://example.com/shared/session.json
```

The source is a chat.elixpo session id, a file path, `-` for standard input,
or an `https://` link. A source of 1-64 letters, digits, `-` or `_` that is
not a file in the current folder is a chat.elixpo session id: Crumb fetches
it with your `crumb chat login` sign-in (see `crumb chat sessions`). A file
of the same name wins.

Any other scheme, including `http://` and `file://`, is refused, as is a link
with a user name or password in it. A download follows at most five
redirects, and only to other `https://` links. Every source is limited to
32 MiB. Only a link on `https://chat.elixpo.com` gets the chat.elixpo
sign-in, and then redirects are followed only within that origin; every
other host gets no credentials. See the
[contract](../development/teleport-contract.md).

| chat.elixpo answer | Crumb says |
|---|---|
| 401 | The sign-in expired or was revoked; it is deleted, run `crumb chat login` |
| 404 | The session was not found, or it is not yours |
| 409 | A turn is still running on the web; wait for it or stop it there |
| 429 | 30 moves every 10 minutes; try again in the time `Retry-After` gives |

After the import Crumb shows the session's summary, which says when turns
were left out or changes exist only on the website.

The import is the same as `crumb session import`: the session gets a new id,
the file cannot change permissions, settings, hooks or tools, and the file's
mode is reported but never used. Crumb prints the new id and the folder it
was saved in:

```text
◆ Teleported session.json into session crumb-9930-1766486400000
  Saved in /home/me/project/.crumb/sessions/crumb/crumb-9930-1766486400000
  2 conversation turns, 1 tasks
  The session was on git branch fix/build at commit c34f28b9d1e0; this folder is on another branch.
  Fetch origin and switch to fix/build? [y/N]
```

When the file names a git branch and commit, Crumb compares them with the
folder. If the folder is on another branch, it asks before it runs
`git fetch origin <branch>` and `git switch <branch>`; anything but `y` or
`yes` leaves the folder alone and prints the two commands instead. It never
asks, and never runs git, when the file came on standard input or standard
input is not a terminal. A branch name with characters other than letters,
digits, `-`, `_`, `.` and `/` is ignored.

## `crumb session open --vscode`

Opens a session of the current folder in the Crumb extension for VS Code.

```bash
crumb session open --vscode <id>
```

Crumb builds a link and opens it with `code --open-url`, or with the default
URL opener when `code` is not on your `PATH`, and prints the link either way:

```text
vscode://elixpo.crumb-agent/session?id=crumb-9930-1766486400000&cwd=%2Fhome%2Fme%2Fproject
```

Inside Crumb, `/session vscode` does the same for the current session, and
`/session vscode <id>` for another one. The extension checks the id and only
opens the session in a folder that is already open, or after you agree to
open that folder.

## `crumb completions`

Prints a completion script for `bash`, `zsh`, `fish` or `powershell` (`pwsh`
works too).

```bash
crumb completions bash > ~/.local/share/bash-completion/completions/crumb
```

```powershell
crumb completions powershell | Out-String | Invoke-Expression
```

See [Terminal input and accessibility](../development/terminal-input.md) for the
other shells.

## `crumb jobs`

Works with the current folder's [background jobs](../development/background-jobs.md).
Jobs are created from the interactive terminal with `/jobs create` or
`/jobs schedule`.

```bash
crumb jobs list
crumb jobs tick
crumb jobs run <id>
```

`list` prints JSON without the request text (`[]` when there are no jobs). `tick`
starts the scheduled jobs that are due and prints how many it launched, for
example `launched 0 due jobs`. `run` claims and runs one due job, which calls a
model.

## `crumb research`

Runs a [research loop](../guides/research-loop.md): the agent changes only the
files a spec allows, Crumb runs a fixed experiment command, and keeps the change
when the metric improves.

```bash
crumb research run [--spec research.md] [--background]
crumb research status
crumb research stop
crumb research log
```

`run` reads `research.md` unless `--spec` names another file, and must run from
the repository root. `--background` starts it as a job that `/jobs` lists.
`status` prints the current experiment, best metric and elapsed time; `stop`
ends the loop after its current step; `log` prints `results.tsv`.

## `crumb --version`

```bash
crumb --version
```

Prints the version, for example `crumb 1.6.0`. `-V` does the same.
