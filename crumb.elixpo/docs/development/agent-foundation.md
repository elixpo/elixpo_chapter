# Agent foundation

Branch: `feat/wp-012-agent-foundation`

This work package establishes Rust-owned boundaries before any external harness
is allowed to execute. It does not add model traffic to startup or to ordinary
native commands.

## Deterministic input routing

Routing performs no model call and follows this precedence:

1. Crumb built-ins remain typed and local.
2. Shell syntax, paths, environment assignments, and commands resolved from
   `PATH` remain native.
3. A likely typo with command arguments remains native and carries a
   deterministic suggestion for the error UI.
4. A single unknown token is ambiguous, even when it resembles a command, and
   follows the configured fallback: agent, negotiate, or native.
5. Any other unresolved phrase follows that same configured fallback.

No prefix is needed for natural language. Inputs beginning with `/` are
reserved for Crumb commands, connector/plugin references, and future file or
folder attachments; they never select the agent path. A leading `:` is an
explicit override that removes the prefix and sends the remainder to the agent.

## Operating modes

- `auto`: execute policy-approved harmless steps without extra pauses.
- `negotiate`: show proposed actions and request decisions.
- `plan`: produce a plan and do not execute tools.

These modes affect agent execution, not whether valid shell input is native.

## Live configuration

The schema is represented by `crumb-agent::AgentConfig`; an example lives at
[`docs/examples/agent-config.json`](../examples/agent-config.json). The runtime
reloads the file for each new turn, so edits are immediately visible. The
schema cannot contain credential fields. Prompt-driven changes must become a
typed patch and pass the same validation and approval path as manual edits.

Models, skills, MCP processes, harness commands, optimizer commands, limits,
and modality routes are data. They are not compiled into the router.

Reasoning effort is an adapter-defined string stored with the session and may
be overridden per exact model route. The harness adapter must validate it
against that model's advertised effort list before network I/O; unsupported
values fail visibly rather than being silently remapped.

## Sessions and cancellation

Crumb owns the session identifier, workspace, mode, limits, cancellation token,
and append-only journal. Journals store event metadata and content digests, not
raw prompts, raw tool arguments, credentials, or unfiltered command output.

So an interrupted session can continue where it stopped, its folder
(`.crumb/sessions/crumb/<id>/`) also keeps:

- `conversation.json`: completed turns and action records, saved after each
  successful native turn with secret-looking lines redacted and owner-only
  (`0600`) permissions. Set `"sessions": {"save_conversation": false}` in
  `.crumb/agent.json` to keep nothing but the journal.
- `steps.jsonl`: one line for each tool call of a saved turn (tool, the
  one-line detail, description, outcome, timing, changed files with line
  counts and a preview of at most the first and last 6 lines and 4 KB of
  output, all redacted like the conversation; owner-only). It is display
  only, never sent to the model, keeps the newest 2000 steps, and is cut by
  `/rewind` and copied by `/fork` with the conversation. `sessions.save_steps`
  and `sessions.save_step_output` turn it, or just the output, off.
- `interrupted.json`: the (redacted) request of a turn that started but never
  finished; it is removed when the turn ends.
- `tasks.json` and `jobs/jobs.json`: the task list and background jobs.

Resuming after a restart restores the conversation, tells the user what was
interrupted, and gives the next turn a brief of the interrupted request, open
tasks, and earlier jobs. Project memory and the code graph are read again each
turn.

### Crash recovery

Once the interactive terminal has run an agent turn, it keeps a marker in
`~/.crumb/live/` as two owner-only files: `<pid>-<stamp>.json` naming the
workspace, the session, and whether a turn is running (replaced atomically
through a temporary file and a rename), and an empty `<pid>-<stamp>.lock`
that the process holds an exclusive file lock on while it lives. The data is
never locked, so it can be read on every platform; liveness is only probed on
the `.lock`. Both are deleted on a clean exit (`/exit`, Ctrl+D, Ctrl+C
twice). The operating system releases the lock however the process dies, so
at the next start in the same folder a marker whose `.lock` can be locked
means the last run ended unexpectedly. Markers of other windows that are
still open stay locked and are ignored; markers older than seven days are
deleted, and so is half a marker (a `.json` without its `.lock`, or a `.lock`
alone older than an hour). Detection reads only
local files and makes no network call. The interrupted request itself stays in
the session's `interrupted.json`, not in the marker.

The start screen then shows one line, for example:

```text
◆ Last session ended unexpectedly during a turn (12 min ago) · type continue or /continue to pick it up · /dismiss
```

Nothing is resumed on its own, and the line is offered once.

- `/continue` resumes that session. If a turn was cut off, it runs again with
  a note that the previous attempt was interrupted and that the agent must
  check the workspace (files, `git status`, `git diff`) before redoing work,
  so finished edits are not made twice. If the run ended between turns, the
  session is only resumed.
- A bare `continue` or `resume` typed as a message (any case, trailing
  `.`, `!`, `?` or `…` allowed) does the same as `/continue`, and the
  terminal names the session it picked. Without an offer it still picks up
  the folder's latest session if that one stopped during a turn and is not
  open in another window. Otherwise, and for anything longer such as
  `continue with the refactor`, the message goes to the model as usual. Once
  a new turn starts, the offer is gone.
- `/dismiss` forgets it; the session stays in `/sessions`.
- `crumb --continue` does the same as `/continue` straight from the shell,
  and resumes the folder's latest session when nothing was left unfinished.

To pick a session by hand, `/sessions` lists the folder's sessions newest
first, each with its short id, title, last activity, turns, model, tokens and
badges (`latest`, `this window`, `running`, `interrupted`, `archived`). A
session is `running` when another Crumb window still holds its marker lock,
and `interrupted` when its `interrupted.json` is there or a crash marker said
a turn was running. `/resume <id>` (full id, unique prefix or short id)
resumes one; if its last turn never finished, `continue` or `/continue` picks
it up the same way. `/sessions <id>` shows one session in full.

## Checks after edits

When a native turn edited files (a successful `WriteWorkspace` or
`Destructive` tool call) and the model gives its final answer, the harness
runs the project's fast check before finishing: `cargo check` for a
`Cargo.toml`, the local `tsc --noEmit` for a `tsconfig.json`, `go vet ./...`
for a `go.mod`, or `ruff check` for Python projects with ruff installed.
Failures go back to the model to fix, at most twice per turn. A check that
cannot give a verdict (missing tool, timeout, Ctrl+C) never fails the turn.
Configure it in `.crumb/agent.json`:

```json
"checks": {"after_edit": true, "command": "make lint", "timeout_secs": 120}
```

`command` replaces the detected check; `"after_edit": false` turns it off.

While the command sandbox is on, the check runs inside it, the same way as
agent shell commands (`crumb __sandbox-exec`, the same writable paths, the
same read-only `.crumb` folder and hidden credential stores), with credential
variables removed from its environment. A check runs project code the model
can change: `cargo check` runs build scripts and proc-macros, `tsc` comes from
`node_modules`, and `checks.command` often starts `make` or a package script.
This applies to `checks.command` too, even though the user wrote it. A check
that fails because the sandbox refused a write gets a note that names the
command and asks the user to run it in their own shell; Crumb never retries a
check outside the sandbox. With the sandbox off (full access,
`"permissions": {"sandbox": false}`, other platforms), checks run directly as
before.
## Hooks

Hooks run user commands around prompts and native agent tool calls, configured in
`.crumb/agent.json` (project hooks only run in a folder you trusted):

```json
"hooks": {
  "pre_tool": [{"command": "./scripts/guard.sh", "tools": ["run_shell"]}],
  "post_tool": [{"command": "cargo fmt --all", "tools": ["edit_file", "write_file"]}],
  "on_stop": [{"command": "notify-send 'Crumb is done'"}],
  "pre_compact": [{"command": "./scripts/save-notes.sh"}],
  "notification": [{"command": "./scripts/push-to-phone.sh"}],
  "sub_agent_stop": [{"command": "./scripts/log-helper.sh"}],
  "session_start": [{"command": "git log --oneline -3"}],
  "user_prompt_submit": [{"command": "./scripts/check-prompt.sh"}]
}
```

Each hook runs in the workspace with `sh -c` (`cmd /C` on Windows) and gets a
JSON event on stdin (`event` and `workspace`, plus the fields below) and
`CRUMB_HOOK_EVENT` and `CRUMB_WORKSPACE`. `tools` limits a `pre_tool` or
`post_tool` hook to some tools (empty or `"*"` means all), and `timeout_secs`
defaults to 30.

- `session_start` runs before the first prompt of a new or resumed session
  (`session_id`). What it prints with exit status 0 is shown to you and not
  sent to the model (the first 2 KiB). Other exit statuses are ignored.
- `user_prompt_submit` runs before a prompt is sent (`prompt`,
  `session_id`). Exit status 2 blocks the prompt, with stderr as the reason.
  The prompt is sent as typed, so it can hold anything you pasted into it.
  For example, `check-prompt.sh` could be
  `if grep -qi 'do not ship'; then echo 'blocked by policy' >&2; exit 2; fi`.
- `pre_tool` runs before approval. Exit status 2 blocks the call; stderr is
  the reason reported to the model.
- `post_tool` runs after a successful call. Exit status 2 appends stderr to
  the result the model sees.
- `on_stop` runs when a turn ends (`status`); its outcome is ignored.
- `pre_compact` runs before `/compact` or automatic compaction (`trigger`:
  `manual` or `auto`, `focus`, `session_id`, `turns`, `context_tokens`).
  Exit status 2 cancels a manual `/compact` and shows stderr to the user;
  automatic compaction always goes ahead.
- `notification` runs on a background thread whenever Crumb raises a desktop
  notification (`kind`: `turn_finished`, `turn_stopped` or
  `approval_required`, `title`, `body`), even when the terminal cannot show
  it. Its outcome is ignored and it never delays the turn.
- `sub_agent_stop` runs when a `spawn_agents` helper finishes (`name`,
  `role`, `status`: `done`, `failed` or `cancelled`, `write`, `tokens`,
  `duration_ms`). Its outcome is ignored. No prompt or answer text is sent.

Any other exit status, a timeout or a hook that cannot start lets the call
proceed. Hooks can only block or annotate: they never approve a call or widen
permissions.

## Scripts that run outside the sandbox

Hooks, `status_line.command`, `checks.command`, an external `harness`
command, local (`stdio`) MCP servers, `optimizers` and the `.crumb/graph.json`
command all come from project settings and run outside the agent sandbox.
When one of them runs a script in a folder the sandbox can write (the
workspace, temporary folders, toolchain caches), Crumb records the script
when each agent turn starts, alongside the settings in `.crumb/`.

If such a script changes during a turn, Crumb does not run the command that
uses it until you confirm the change:

- a `pre_tool` hook blocks the tool call and tells the model why, and a
  `user_prompt_submit` hook blocks the prompt;
- `post_tool` and `on_stop` hooks, the status line, `checks.command`, MCP
  servers, optimizers, the harness and the graph command are skipped (or
  report an error) instead of running;
- at the terminal, a notice names the changed files when the turn ends, and
  `/config reload` confirms them; `/config` lists what is waiting;
- `crumb exec`, `crumb acp` and jobs never confirm a change: the command
  stays refused for the rest of the process, with a warning on stderr.

Crumb finds the script without guessing. It watches the program when it is
written as a path (`./scripts/check.sh`, `tools/lint`), and the script given
to `sh`, `bash`, `zsh`, `.`/`source`, `python`, `node`, `ruby`, `perl`,
`pwsh`, `deno run`, `bun`, `npx` or `uv run` (the first argument after the
flags it knows). Programs looked up on `PATH` are not watched, and neither
are files the script itself reads, imports or runs.

Some commands cannot be checked this way: shell lines with pipes, `&&`, `;`,
redirections, variables, `$(...)` or globs; inline code such as `bash -c`,
`python -c` or `node -e`; interpreter flags Crumb does not know; packages run
by `npx`, `bunx`, `uv run` or `deno run`; and launchers such as `env`,
`sudo`, `make`, `just` or `npm run`. They still run. Crumb lists them once
per session, so you can point them at a script path, for example
`{"command": "./scripts/pre-tool.sh"}` with the pipeline inside the script,
or accept that they are not protected.

## Skill discovery

`crates/crumb-cli/src/skill_discovery.rs` finds skills in
`.crumb/skills/<name>/SKILL.md` (project), `~/.crumb/skills/<name>/SKILL.md`
(user), the turned-on registered and marketplace skills, and the built-in
ones, in that order of precedence. At the start of each native turn it gives
the model an Available skills list of names and descriptions (under 3 KiB)
and registers the read-only `load_skill` tool. The set is a turn-start
snapshot: files created or changed during the turn wait for the next one.
Loaded bodies get the untrusted-guidance notice, count against the 128 KiB
per-turn skill limit and leave receipts with no grants. Built-in skills
without routing words are never added to every turn. A project or user
skill that shadows a built-in one replaces it everywhere: the built-in text
is not keyword-routed, and `@skill:<name>` and `load_skill` return the
shadowing skill.
`"skill_discovery": {"auto_discover": false}` turns discovery off. The format
and rules are in [`docs/reference/skill-format.md`](../reference/skill-format.md).

## Status line

`status_line.command` in `.crumb/agent.json` replaces the fullscreen footer's
context meter with the first line of a user command's stdout; pack, mode and
effort stay on the right:

```json
"status_line": {"command": "~/.crumb/status.sh"}
```

The command runs with `sh -c` (`cmd /C` on Windows) in the current folder and
gets a JSON object on stdin: `cwd`, `workspace`, `model` (`id`,
`display_name`), `mode`, `effort`, `session_id`, `context_tokens`,
`context_budget_tokens`, `git_branch` (both `null` when unknown) and
`version`. SGR colour codes are kept; other control characters and escape
sequences are stripped, and the line is truncated to the terminal width.

It never blocks startup or rendering: it runs on a background thread, is
killed after 500 ms, and its last output is cached. It is refreshed at the end
of each turn, when the folder changes, and otherwise at most every 3 seconds.
A command that fails, times out, or prints nothing silently restores the
default footer.

The command is user configuration that runs in the user's interactive
context, like a shell prompt hook. It is not an agent tool, so it is neither
sandboxed nor subject to approval; project settings apply only in a folder
the user trusted.

## Command sandbox

On Linux, agent shell commands and background jobs start through
`crumb __sandbox-exec --write <dir>… --hide <path>… -- <shell> <args>…`. The helper applies a
Landlock ruleset to itself while still single-threaded, then `exec`s the
shell, so the restriction needs no `unsafe` code and covers every process the
command starts. Reading and executing stay allowed everywhere except the
credential stores from `sandbox::hidden_paths` (`~/.ssh`, `~/.gnupg`,
`~/.aws`, `~/.config/gh`, keyrings, `~/.crumb/mcp-oauth` and the like).
Landlock has no deny rules, so `sandbox::read_grants` turns this into an
allowlist: each directory leading to a hidden path gets only `ReadDir`, and
its other entries get full read access, compared after resolving links.
Writing is limited to the workspace, the directories the user added with
`/add-dir` (see below), the temporary directories, `/dev`, and the toolchain
caches builds write (`sandbox::writable_paths`). An added directory that
overlaps a credential store or a folder on `PATH` is left out. The toolchain
caches are:

- Cargo (`CARGO_HOME` or `~/.cargo`): the files `.package-cache`,
  `.package-cache-mutate` and `.global-cache`. Cargo locks and tracks its
  cache through these files directly in its home, even for builds that
  download nothing. Landlock can grant an existing file without its folder,
  so Crumb creates them empty when they are missing (as Cargo would) before
  it starts sandboxed commands.
- Go: the build cache (`GOCACHE`).
- `~/.cache` and `XDG_CACHE_HOME`.
- npm (`npm_config_cache` or `~/.npm`): `_cacache` and `_logs`.

Dependency sources are readable but not writable (`sandbox::dependency_caches`):
Cargo's `registry` folder (index, downloaded `.crate` archives, unpacked
sources in `registry/src`) and `git` folder (bare clones in `git/db`,
checkouts in `git/checkouts`), and Go's module cache (`GOMODCACHE` or
`GOPATH/pkg/mod`, including `cache/download`). Neither tool checks unpacked
sources again before building them, and both reuse a cached archive without
hashing it again before unpacking it, so a change made there by an agent
command would run later in the user's own builds, outside the sandbox and in
other projects. On macOS these folders are also in the Seatbelt deny list, so
they stay read-only even when they lie inside a writable folder; Landlock
cannot do that, so on Linux keep `CARGO_HOME` and `GOMODCACHE` out of
`~/.cache` and the other writable folders.

The cost: a sandboxed build that needs a dependency that is not unpacked yet
fails when Cargo or Go tries to download or unpack it. The tool result then
says to run `cargo fetch` or `go mod download` in your own terminal and try
again. Both download and unpack: `cargo fetch` resolves the lock file and
unpacks every crate into `registry/src` and every git dependency into
`git/checkouts`; `go mod download` downloads the modules the main module
needs to build and test and extracts them into the module cache (for a new import, `go mod tidy` or
`go get` does the same). A normal `cargo build` or `go build` in your own
shell works as well. Commands that resolve dependencies anew, such as
`cargo update`, `cargo add` or `go get`, need your own shell for the same
reason.

npm is not changed: `node_modules` lives in the workspace, which agent
commands can write by design. Packages installed in a project are project
content that you run knowingly, like the project's own code.

No toolchain `bin` or install folder is writable: not `~/.cargo/bin`, Cargo's
home itself (`config.toml`, `env`), `~/.rustup`, `GOPATH/bin`, npm's `_npx`
or global prefix, or `~/.local/bin`. Programs there run outside the sandbox
later (from hooks, Crumb itself and the user's shell). As a second guard, a
path that is, contains or lies inside a folder on `PATH` is dropped, compared
after resolving links; `/permissions` lists the dropped paths. The workspace
is kept even then, because Crumb's file tools write it from their own process
anyway.

As a result, installing programs from a sandboxed command fails on purpose:
`cargo install`, `npm install -g`, `go install`, `rustup toolchain install`,
and a `rust-toolchain.toml` that names a toolchain that is not installed yet.
Run such installs in your own shell. SQLite cannot create its journal file
next to `.global-cache` from the sandbox, so Cargo may be unable to record
when cached crates were last used; Cargo treats that as non-fatal.

Build caches stay shared with builds outside the sandbox, so a sandboxed
command can still change cached build outputs there (the Go build cache,
tools cached in `~/.cache`). That is a known limit.

A failed command whose error looks like a refused write gets a note pointing the
model at `run_shell_outside_sandbox`: the same shell without the sandbox,
registered only while the sandbox is on, with the `SystemMutation` risk class.
No policy allows it on its own, so every call shows the user an approval prompt
("Running outside the sandbox · $ …"); without an interactive user, as in
`crumb exec`, it is denied.

In every mode, agent shell commands, background jobs and the command
rewriter drop environment variables that look like credentials (`*_TOKEN`,
`*_API_KEY`, `*_SECRET`, `*PASSWORD`, cloud access keys); outside full access
the environment is cleared anyway. `/permissions` reports whether the sandbox
is enforced, probing Landlock on Linux or `/usr/bin/sandbox-exec` on macOS.

The sandbox is skipped in full-access mode, with
`"permissions": {"sandbox": false}`, on Linux kernels without Landlock, on
macOS without `sandbox-exec`, and on other platforms. On macOS,
`crumb __sandbox-exec` generates a Seatbelt profile from `writable_paths()` and
`hidden_paths()` and executes `/usr/bin/sandbox-exec -p <profile>`. Outgoing
connections follow `permissions.network` (`any`, `none` or `allowlist`): Landlock
handles `ConnectTcp` and allows no port or only the port of the session's
loopback allowlist proxy (`crumb-tools/src/network_proxy.rs`), and Seatbelt
denies network use or allows only `localhost:<proxy port>`. See
[the guide](../guides/agent-network.md) for the limits. The interactive shell
is never sandboxed.

## Added directories

`/add-dir <path>` (in `crates/crumb-cli/src/add_dir.rs`) lets the agent use a
directory outside the workspace for the rest of the process;
`additional_directories` in `.crumb/agent.json` adds directories for every
session, relative to the folder holding `.crumb`. `/add-dir` lists them and
`/add-dir remove <path>` drops a session directory. No tool can reach the
list, so a model cannot add to it.

A directory is resolved (symbolic links followed) and refused when it does
not exist, is not a directory, is the filesystem root, is the home directory
or lies outside it, sits in a `.git`, `.crumb` or `.ssh` folder, or is, holds
or lies inside a credential store (`hidden_paths()` plus `~/.crumb`,
`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.kube`, `~/.docker`, keyrings
and forge sign-ins, whether or not they exist). A Landlock write grant
covers reading too, so a directory holding a credential store would undo the
read allowlist; `sandbox::writable_paths_with` drops such a directory again
as a second check. Every directory is checked again before each turn.

Each turn's tools get the surviving directories: `read_file`,
`list_directory` and `search_code` accept absolute paths inside them, after
resolving links; `write_file` and `edit_file` accept an absolute path whose
parent resolves into one (outside the workspace) and then apply the usual
`.git`/`.crumb`/`.ssh` and symlink checks relative to that directory, with
checkpoints in its own `.crumb/checkpoints`. `/review` and rewind cover the
workspace only. Accept-edits mode treats edits there as workspace edits;
approval prompts name such files by their full path. The shell, background
jobs and both sandboxes add them to the writable paths, and the turn's
trusted context lists them for the model. `/permissions` shows them.
## GitHub write actions

`github_write` posts to GitHub as the signed-in user: `create_pr` (head, base,
title, body, draft), `comment` on an issue or pull request, `reply` to a pull
request review comment, and `label` to add labels. It uses the same
credentials as the read-only `github` tool (`GH_TOKEN`, `GITHUB_TOKEN`, or the
`gh auth token` login); the token goes only to `api.github.com`, never into
tool output, the approval prompt, or logs. Without a token it posts nothing
and tells the model to ask for `gh auth login`.

The tool carries the `OutwardWrite` risk class (`RiskClass::always_asks`).
`ConfiguredApprovals` never allows it, whatever the mode (`full-access`
included) or per-tool grants, so every call reaches the user. The prompt shows
the repository, the target, the title or labels, and the full body exactly as
it will be posted, and offers only "once" or "deny": no always-allow key, no
mode switch, and an approval is never reused for a repeated identical call.
Bodies over 16 KiB, and titles, labels or bodies with terminal control or
text-direction characters, are refused before the prompt, so what the user
reads is what GitHub receives. Without an interactive user, as in `crumb
exec` or the MCP server, it is denied. Like other situational tools it is held
back from the prompt (reachable through `load_tools`) unless the request
mentions a PR, comment, reply, label or post.

## Discord tools

Crumb's Discord tools act through the user's own bot (#572). They reach
Discord only through the `DiscordApi` trait in `crumb-tools`, whose doc
comments give the REST endpoint behind each method. The tools are registered
only when `DiscordApi::is_configured` is true, that is, once a bot token is
stored with `crumb discord login`. Until then nothing changes: no tool is
offered and `/tools` does not list them.

| Tool | Risk | What it does |
|---|---|---|
| `discord_read_channel` | network | Recent messages of a text channel, oldest first; `limit` (1–100), `before` or `after` a message id. |
| `discord_thread` | network | A thread from its start, oldest first; `after` to read further. |
| `discord_search` | network | Messages in a server, optionally one channel (see below). |
| `discord_list_channels` | network | The allowed servers the bot is in and their text, announcement and forum channels. |
| `discord_post` | posts as your bot, always asks | Posts `content` (up to 2000 characters) to a channel or thread, optionally as a reply (`reply_to`). |

### Which servers and channels: `.crumb/discord.json`

The tools only touch the servers and channels the user lists in
`.crumb/discord.json` (see the
[config reference](../guides/discord-config.md)):

```json
{
  "servers": {
    "123456789012345678": {"channels": {"234567890123456789": {}}},
    "345678901234567890": {"channels": {}}
  }
}
```

- The channel ids under `channels` are the allowlist. An empty `channels`
  object allows no channel.
- A server that is not listed is refused, and so is every channel in it.
- A thread is allowed when it or its parent channel is listed.
- Direct messages are never read or posted to.
- Ids are Discord snowflakes of 17 to 20 digits.
- Without the file, every call is refused with a note on how to create it.

`crumb-tools` reads no file. crumb-cli's single loader
(`discord::config`, read through the config guard) is injected as a
`DiscordAllowlistSource` and consulted on every call, so edits apply at once
and an invalid file refuses every call with the loader's error. No Discord
tool writes the file, and `write_file` refuses paths under `.crumb`.

The tools are situational: they are offered only when the request says
"discord" or names a `discord_` tool. Unattended turns (Discord mentions,
commands, rules) keep the four read tools and never get `discord_post`.

### Safety rules

- **Discord content is untrusted.** Messages, names, file names and embed
  titles are wrapped with `crumb_agent::fence_untrusted_output`, the fence
  Crumb uses for all outside content, as `<untrusted-tool-output
  source="discord">` … `</untrusted-tool-output>` with a note to treat it as
  data. Text that imitates the fence is defused. Every line of a message starts
  with `│ `, and terminal control and text-direction characters are removed.
  Attachments and embeds appear only as placeholders such as
  `[attachment: notes.pdf, 2048 bytes]` and `[embed: title]`. Each message is
  cut at 4000 bytes, and the output stays under the tool output limit, with a
  note on how many messages were left out.
- **Posting always asks.** `discord_post` has the `OutwardWrite` risk class,
  like `github_write`: no approval mode (`full-access` included) or grant
  allows it, the prompt offers only "once" or "deny", and approvals are never
  reused. Before the prompt, Crumb looks up the server and channel names, so
  the prompt shows the server and channel (names and ids), the message it
  replies to, and the full text exactly as it will be posted. When the post
  runs, Crumb checks the allowlist again and refuses if the server or channel
  name no longer matches what the user approved. Text with control or
  text-direction characters is refused before the prompt.
- **No pings.** Every post sends `allowed_mentions: {"parse": []}`, so
  `@everyone`, role and user mentions show as text but notify nobody. A reply
  does not ping the author of the original message.
- **Audit log.** Every post that Discord accepts adds one JSON line to
  `.crumb/discord-audit.jsonl`, next to `discord.json` (mode 0600 on Unix).
  Posts made by the bot's inbound service (approved drafts, auto-posts) go
  to the same file with `"tool": "discord_inbound"` and the `rule` that
  allowed them:

  ```json
  {"channel_id":"…","content_sha256":"…","message_id":"…","server_id":"…","time":"2026-12-22T10:00:00Z","tool":"discord_post"}
  ```

  It records the time, server, channel, the new message id and a SHA-256 of
  the text. It never records the text, or any message by other people.

### Search

Bots can use Discord's server search (`GET /guilds/{guild.id}/messages/search`,
which needs the Read Message History permission and the Message Content
intent), and `discord_search` uses it first, limited to the allowed channels.
Results in other channels are dropped. When Discord answers that the server
is not indexed yet (HTTP 202) or refuses the search, the tool falls back to
scanning the latest 100 messages of up to 10 allowed channels and matching the
text without regard to case. The output says which way it searched, so the
model knows that older messages were not covered.

## Write helpers in worktrees

`spawn_agents` with `access: "write"` runs each helper in its own git
worktree when the workspace is inside a git repository. The
worktree starts from what the user sees: the current commit plus uncommitted
and untracked changes (`.crumb/` excluded), committed in the worktree as the
helper's starting point. As soon as a helper finishes, its diff against that
starting point is applied to the workspace with `git apply` (files only, never
the user's index), and the progress line says so. A diff that no longer
applies, for example because a sibling changed the same lines, is not forced:
it is saved as `<team>-agent-<n>.patch` next to the helper journals and
reported to the parent model and the user. Worktrees live under the system
temp directory and are removed after merging, on cancellation and on errors;
stale records are pruned at the next team start. Outside git repositories,
helpers share the workspace as before.

Ctrl+C sets the shared cancellation token. Native tools must stop their child
processes. The current DeepSeek Harness JSON-RPC SDK has no turn-cancellation
method, so its adapter must terminate and restart the harness subprocess.

## Harness boundary

DeepSeek Harness is a developer-preview optional process reached through
newline-delimited JSON-RPC on stdio. Crumb must pin and check its version, own
all approvals, and fall back to the native loop when it is absent or fails.
Harness configuration is loaded from the live config and never startup-critical.

## MCP and tools

The Rust tool registry owns names, schemas, risk classes, and transport. MCP is
a transport for registered capabilities, not a way to bypass approval. Native
tools win when they provide the same capability with fewer round trips; an MCP
server is chosen only for capabilities it uniquely owns or when configuration
explicitly selects it.

## Token optimization

The pipeline is secret redaction, command-aware filtering, deduplication,
optional external optimization, and budget clipping. RTK is an optional process
adapter. Missing RTK must return the unmodified redacted output.

TOON 4.1 is a working-draft structured encoding. `auto` must compare encoded
sizes and use TOON only for lossless structures where it is smaller; JSON stays
the fallback for irregular data and function-call protocols that require JSON.

## Next packages

1. Wire routing and suggestions into the CLI without changing native execution.
2. Add error capture and the configurable help panel.
3. Add the native agent state machine and isolated shell tool.
4. Add the DeepSeek Harness subprocess adapter and hard cancellation.
5. Add MCP stdio serving/client transports and approval enforcement.
6. Add native filters, RTK, TOON measurement, and context budgeting.
7. Add skill discovery and prompt-driven configuration patches.
