# Changelog

This file records notable public changes to Crumb. Until the first stable
release, behavior and interfaces may change without compatibility guarantees.

## 1.9.0 - 2026-12-21

### Security

- Agent commands can no longer read credential stores. On Linux the
  Landlock sandbox now grants read access by allowlist, so `~/.ssh`,
  `~/.gnupg`, `~/.config/gh`, keyrings and Crumb's own MCP sign-ins are
  hidden from agent commands, background jobs and the command rewriter.
- Credential-looking environment variables (`*_TOKEN`, `*_API_KEY`,
  `*_SECRET`, `*PASSWORD`, cloud access keys) are dropped from agent
  commands in every mode, including full access.
- On macOS, agent commands run under Seatbelt (`sandbox-exec`): writes are
  confined to the workspace and credential stores are hidden. Without
  `sandbox-exec` they run unconfined, and `/permissions` says so.
- `/permissions` reports whether the sandbox is enforced.

### Terminal

- The transcript wraps to the window and reflows on resize. PgUp/PgDn
  scroll half a screen, Ctrl+Home/Ctrl+End jump to the oldest and latest
  output, and Ctrl+O expands or collapses the latest tool output. The
  external editor moves from Ctrl+O to Ctrl+G.
- Esc stops a running turn, and a second press returns to the prompt.
  F9 hands the mouse to the terminal so text can be selected and copied.
- Follow-ups typed during a turn are edited like the prompt: word moves,
  Ctrl+W/K/U, Up and Down through earlier follow-ups, and Shift+Enter,
  Alt+Enter or Ctrl+J for a new line. Pasted text arrives whole.
- Edit approvals name the file and show a coloured diff; a finished edit
  becomes a collapsible diff in the transcript.
- Tool approvals are a compact block in the transcript instead of being
  drawn over the composer. While one waits, the bottom row shows its
  choices, and the wheel and PgUp/PgDn scroll the transcript. Choices
  saved for the project (a, s, f) say which settings file they changed.
- Every status line during a turn (queued follow-ups, steering, pause,
  cancel, compaction) goes into the transcript beside the tool activity,
  and failed tools are shown in red.
- Resizing during a turn, an approval or a paused turn redraws the whole
  screen, and the footer is refitted instead of spilling onto the next row.
- Slash-command output is styled in the full-screen transcript.
- Streamed answers render incrementally, so long answers stay smooth.

### Agent

- `/compact [focus]` replaces older turns with a summary written by the
  active model; automatic compaction does the same and says so after the
  answer. The summary is redacted, saved with the session and restored
  on resume. If summarising fails, compaction falls back to dropping turns.

### MCP

- `/mcp` opens a panel listing the project's servers and their status, from
  which you can sign in, sign out, enable, disable or remove a server,
  by keyboard or mouse. Changes apply from the next request.
  `crumb mcp enable` and `disable` are new.
- `crumb mcp login github` signs in to GitHub's MCP server through the
  device flow (enter the code shown at github.com/login/device). `--scope`
  replaces the default `repo read:org`.
- `crumb mcp add cloudflare` and `crumb mcp add github` need no URL.

### Shell completion

- PowerShell completion ignores words after the cursor, so completing in
  the middle of a line offers the right choices.

## 1.8.2 - 2026-12-19

### Security

- In sensitive-only mode, shell commands that touch credential stores now
  ask first. The folder checks only matched right after a space, so
  `~/.ssh/...` and absolute paths slipped through, and many CLI stores
  were not listed. Covered now: SSH, GnuPG, AWS, Azure, gcloud, gh,
  glab, hub, `.netrc`, `.git-credentials`, Docker, kube, pass, keyrings,
  `.pypirc`, Cargo credentials and Crumb's own sign-ins and key file, plus
  `gh auth token`, `glab auth`, `secret-tool` and macOS `security`.
- The agent is told never to read or use other programs' credentials.

### MCP

- Linear and GitLab tools load after `crumb mcp login`. In 1.8.1 both
  servers were rejected (Linear lists 135 tools; both use multi-line tool
  descriptions), so the agent saw none of their tools. Descriptions keep
  newlines, long ones are cut to 2 KiB, a single unusable tool is left
  out instead of failing the server, and a server may list 256 tools.
- MCP tools wait behind `load_tools` unless the request names a small
  server, and a request never offers more than 128 tools, the limit of
  OpenAI-compatible providers.

### Terminal

- Ctrl+C always gets you back: a second Ctrl+C, or a cancelled turn
  still running after five seconds, returns to the prompt while the turn
  finishes stopping in the background.
- A shell command that leaves a background process holding its output
  no longer hangs the turn; leftovers get two seconds, then stop.
- Long commands no longer pile up copies of the live activity line, and
  cancel and steering messages no longer drift right.
- The agent writes one short line before each round of tool calls, so
  you can follow what it is checking.

## 1.8.1 - 2026-12-19

### MCP

- `crumb mcp add <id>` knows Atlassian, Context7, GitLab, Hugging Face,
  Linear, Neon, Notion, Sentry, Supabase and Vercel, so no URL is needed;
  `crumb mcp add <id> <url>` still adds any other server.
- Sign-in works with more real servers: those that only accept confidential
  clients (GitLab, Supabase, Hugging Face), those built for the older
  2025-03-26 specification (Atlassian), and those where sign-in is optional
  (Hugging Face, Context7). The `resource` parameter is now sent exactly as
  the server advertises it.
- Without a keyring (headless Linux, builds without one) sign-ins are kept
  in owner-only files under `~/.crumb/mcp-oauth` instead of failing after
  the browser step. On Unix a sign-in file that others can read is refused,
  and `crumb mcp login` asks you to sign in again.

## 1.8.0 - 2026-12-16

### MCP

- Remote MCP servers can sign in with OAuth. `crumb mcp add <id> <url>` adds
  one, `crumb mcp login <id>` signs in through the browser, and
  `crumb mcp list`, `logout` and `remove` manage them. Crumb follows the MCP
  authorization spec (PKCE, resource indicators, dynamic or metadata-document
  client registration) and keeps tokens only in the OS keyring, never in
  `.crumb/agent.json`. Tokens refresh on their own; a server that needs a new
  sign-in is skipped with a note that names `crumb mcp login`.
- The native agent now loads the project's MCP servers. Before, they reached
  only editors and other harnesses through `crumb mcp serve`. A server that
  fails to start is reported in the turn and skipped.

### Agent

- OpenCode joins Codex and Claude Code as a coding backend
  (`"backend": "opencode"`). Each run gets its own throwaway OpenCode config:
  OpenCode's own tools are denied, only Crumb's MCP tools are allowed, and
  your global OpenCode settings and plugins are not loaded, while your
  OpenCode provider logins still work. See
  `docs/examples/agent-config-opencode.json`.

### Pollinations

- The built-in model packs now use `~/.crumb/pollinations.key` too. In 1.7.1
  and 1.7.2 only a provider with an explicit `env:POLLINATIONS_API_KEY`
  credential read the file, so with the default config Crumb still showed
  "run /auth login" after `polli harness crumb on`.

## 1.7.2 - 2026-12-14

### Security

- Under `sensitive-only`, the default approval mode, tools from remote (HTTP)
  MCP servers now ask before each call unless granted with `/plugins allow`.
  They ran without asking before, so with `/connectors on` the agent could
  send mail or post messages without approval. This matches what the MCP
  guide already said. Crumb's own network tools, such as `web_search`, still
  run on their own.

## 1.7.1 - 2026-12-13

### Pollinations

- Crumb also reads a Pollinations key from `~/.crumb/pollinations.key` when
  `POLLINATIONS_API_KEY` is unset, before the `/auth login` connection. A
  setup tool such as `polli harness crumb on` writes a scoped key there; the
  file must be readable by its owner only.

## 1.7.0 - 2026-12-13

### Pollinations

- New accounts work out of the box: the default packs now use free
  Pollinations models. Quick uses `openai/gpt-5.4-nano`, Balanced
  `openai/gpt-6-luna`, Deep and vision `openai/gpt-6.1-sol`, and coding
  `openai/gpt-5.3-codex`. The previous defaults had become paid-only, and
  `Circuit-Overtime/OreoLook` is no longer published. Web search, video,
  audio and 3D still need paid credit.
- `/connectors on` adds Pollinations' hosted Connectors server, so the agent
  can use Gmail, Slack, Notion, Calendar, GitHub and more after you connect
  them once at enter.pollinations.ai. `/connectors off` turns it off. Crumb
  stores no connector secrets, and each tool call still asks for approval.

### Configuration

- Provider and MCP credentials accept `file:/ABSOLUTE/PATH`, a key file
  readable only by its owner, next to `env:` and `keyring:`. Setup tools can
  hand Crumb a scoped key without the OS keyring or a secret in
  `agent.json`.

## 1.6.0 - 2026-12-11

### Agent

- `/init` asks the agent to write or improve a starter `AGENTS.md`: build,
  test and lint commands, layout, conventions and gotchas. It merges an
  existing `CLAUDE.md`, `.cursorrules` or Copilot instructions file, takes an
  optional focus (`/init focus on the Rust crates`), and writes through the
  normal approvals.
- Custom slash commands: Markdown prompt templates in `.crumb/commands/`
  (project) or `~/.crumb/commands/` (user) become `/name` and `/folder:name`
  commands, with `description` and `argument-hint` frontmatter and
  `$ARGUMENTS` / `$1`–`$9` substitution. Built-in commands always win, and
  nothing in a command file is ever executed.
- Custom sub-agent types: define helpers in `.crumb/agents/*.md` or
  `~/.crumb/agents/*.md` with a description, an optional tool allowlist and an
  optional model. The agent can pick them when it starts helpers, and
  `/agents defined` lists them. The allowlist can only remove tools, never add
  them.
- Shift+Tab cycles the session's permission mode: `default`, `accept-edits`
  (workspace file edits run without asking) and `plan` (read-only research;
  writes and commands are refused). The footer shows the active mode, and
  `/permissions session <mode>` sets it directly. Only you can change it, never
  the model.
- `/rewind`, or Esc twice on an empty input box, picks an earlier message and
  restores the conversation, the files Crumb's write tools changed since then,
  or both. Checkpoints are kept per turn in the session folder (owner-only).
  Secrets, binaries and files over 1 MB are not copied, and a file you changed
  after the agent edited it is never overwritten. Changes made by shell
  commands are not tracked.
- New `github_write` tool: the agent can open pull requests, comment on issues
  and PRs, reply to review comments and add labels with your existing GitHub
  sign-in. Every call asks for your approval, even in full-access mode, and
  shows the exact repository, target and text first.

### Composer

- The empty input box now suggests a likely next reply: why a failed command
  failed, the project's test command after the agent edits files, `yes, go
  ahead` when the agent asks to continue, or the command you usually run next.
  Tab fills it in and Enter sends it. It uses local rules only, with no model
  call; `CRUMB_SUGGESTIONS=off` turns it off.
- `CRUMB_SUGGESTIONS=model` adds a model-written suggestion when the local
  rules have none: one small background request after a turn (redacted,
  about 24 output tokens, 4 s timeout). `/cost` lists its tokens.
- Tab now also accepts grey history suggestions while typing, before falling
  back to the completion menu.
- Optional Vim editing: `/vim` toggles it (`/vim on` and `/vim off` also
  work). It is saved in `~/.crumb/settings.json`, and the input box shows
  INSERT, NORMAL or VISUAL. Crumb's own shortcuts keep working in insert mode.
  Emacs stays the default.
- A footer status line of your own: set `status_line.command` in
  `.crumb/agent.json` and Crumb shows the first line of its output, colours
  included, in place of the context meter. The command gets a JSON
  description of the session on stdin and runs in the background with a
  500 ms timeout; on any failure the default footer comes back. Fullscreen
  mode only.

### Editors

- File edits now show as diffs in the editor over ACP, both before approval
  and once done. Files over 256 KB, binaries and secret files send only their
  location. Permission requests offer "Always allow" where Crumb's own
  terminal would.

### Fixes

- MCP servers over HTTP: cancelling a turn now stops in-flight requests, and a
  request that times out closes its connection.
- On Windows, hook commands, `checks.command` and the status line command now
  keep their quotes, so quoted program paths and arguments work.
- Shell completions now offer `exec`, `skill`, `acp`, `--help` and
  `--version`.

## 1.5.5 - 2026-12-01

1.5.4 was prepared but never published; its changes ship here.

### Sign-in

- `crumb auth login` now only signs in to your crumb.elixpo account, and
  always succeeds. If Pollinations isn't connected yet, it says where to
  connect it; once you have, Crumb picks it up on your next request with no
  second sign-in. The account sign-in is kept in the OS credential store.
- `/auth status` shows both the account and Pollinations; `/auth logout`
  removes both.

### Editors

- Every editor is offered a browser sign-in through the Agent Client
  Protocol, not only editors that support terminal sign-in. This also lets
  Crumb be listed in the ACP Registry.

### Terminal

- Command output no longer shows leftovers of terminal escape sequences.
  `git log` printed a stray `=` before its first line because its pager
  switches keypad mode; `tput sgr0` left `(B` behind the same way.
- Progress lines that redraw themselves, such as the sign-in spinner, show
  only their latest state in the full-screen view instead of every frame.
- `crumb exec --help` prints the usage instead of sending "--help" to the
  model as a request.

### Agent

- A correct answer is no longer replaced by the raw contents of a file the
  agent read. A word ending a sentence in that file, such as "merging.",
  was mistaken for an identifier the answer had misquoted.
- Looking up a checkpoint that doesn't exist no longer creates
  `.crumb/checkpoints` in the project.

### Documentation and website

- The README opens with a recording of a Crumb session and credits
  Pollinations with its badge.
- crumb.elixpo.com is redesigned, with full documentation: installation,
  slash commands, shortcuts, approvals, sessions, skills, MCP, hooks,
  headless mode, editor integration, sandbox, configuration and a CLI
  reference.

## 1.5.3 - 2026-12-01

### Terminal

- Crumb runs full screen by default again, like other terminal agents. Set
  `CRUMB_INLINE=1` (or `CRUMB_FULLSCREEN=0`) to keep it inline in your
  terminal's scrollback. Screen-reader mode always runs inline.
- Tool output and streamed answers stay aligned while a turn is running.
  Multi-line output such as a directory listing used to step to the right
  on every line, and tabs in tool output pushed long rows past the edge.

### Agent

- Errors from external MCP servers over HTTP say which status the server
  returned (for example `302 Found`), and a non-2xx response stops the
  request before Crumb reads anything else from it. Redirects are never
  followed, so credentials are not sent to another host.

### Install

- Windows: Crumb is available from a Scoop bucket:
  `scoop bucket add elixpo https://github.com/elixpo/crumb.elixpo` then
  `scoop install elixpo/crumb`.

### Documentation

- `docs/reference/environment.md` lists every `CRUMB_*` environment
  variable, with its accepted values and default.
- `docs/reference/spawned-processes.md` lists every process Crumb starts and
  how each one is confined.

### Dependencies

- rustls 0.23.46, sigstore 0.17, landlock 0.4.8 and other compatible
  updates.

## 1.5.2 - 2026-11-21

### Terminal

- Crumb now runs inline by default, in your terminal's normal scrollback, so
  scrolling, search and selection are the terminal's own and stay smooth.
  `CRUMB_FULLSCREEN=1` brings back the full-screen view.
- `/agents` opens the agent map as a dialog while helpers are working too,
  instead of printing over the live view.
- Requests that quote code, such as "add a function fn f() -> String", go
  to the agent instead of failing in the shell because of `>` or `()`.
  Real commands like `ls | grep x` still run in your shell.

### Agent

- Helper agents (`spawn_agents`) no longer hang at "Thinking · 0 tokens":
  they shared the turn's network connections, which could not make progress
  while the turn waited for them.
- When the sandbox blocks a command you asked for, Crumb can ask you to
  approve running just that command outside the sandbox
  (`run_shell_outside_sandbox`); the model cannot approve it itself.
- The temporary folder used by write helpers is removed when they finish.

### Sign-in and notifications

- `/auth login` shows a moving spinner with the elapsed time while it waits
  for you to approve the sign-in.
- Messages the browser prints when Crumb opens it (for example GTK
  warnings) no longer appear in Crumb's screen.
- On Linux desktops where the terminal can only ring the bell, long tasks
  also show a desktop notification (`notify-send`).

### Security

- Updates rustls to 0.23.46, fixing a moderate advisory (TLS secrets could
  appear in debug output) and three low ones.

## 1.5.1 - 2026-11-21

- `crumb --version` (or `-V`) prints the installed version, for example
  `crumb 1.5.1`.
- `crumb --help` (or `-h`, `crumb help`) lists every command and the `exec`
  options instead of failing with a usage error.
- The MCP HTTP tests no longer fail intermittently on Windows.

## 1.5.0 - 2026-11-20

### Follows your project's instructions

- Crumb reads the project's `AGENTS.md`, the instruction file other coding
  agents use, and falls back to `CLAUDE.md`. Files are read from the
  repository root down to the working folder, so a nested file refines the
  project-wide one; outside a repository only the working folder is read.
  They guide how Crumb works and never grant permissions. Helper agents get
  the same instructions.

### Safer by default

- On Linux, commands Crumb runs for you are confined by the kernel
  (Landlock): they can read the system but can only write inside the
  project, temporary folders and toolchain caches, so files such as
  `~/.ssh` stay out of reach. Your own shell commands are never sandboxed.
  Full-access mode or `"permissions": {"sandbox": false}` turns it off.
  Commands that used to write elsewhere now fail with "Permission denied",
  and Crumb tells the model to ask you instead of retrying.

### Checks its own work

- After editing files, Crumb runs the project's fast check (`cargo check`,
  `tsc --noEmit`, `go vet` or `ruff check`) before finishing and fixes what
  it reports, at most twice per turn. Configure or disable it with
  `"checks"` in `.crumb/agent.json`.

### Hooks

- `"hooks"` in `.crumb/agent.json` runs your own commands before and after
  agent tool calls and when a turn ends. A `pre_tool` hook can block a call,
  a `post_tool` hook can add a note for the model; hooks never approve
  anything.

### Helper agents in worktrees

- Helpers that edit files (`spawn_agents` with write access) now work in
  their own git worktree, starting from what you see, and their changes are
  applied to your workspace as soon as each one finishes. Changes that no
  longer apply are saved as a patch and reported, never forced. Outside git
  repositories, and on Windows for now, helpers share the workspace as
  before.

### Notifications

- When a task runs for more than ten seconds, Crumb asks the terminal for a
  desktop notification when it finishes or needs your approval (kitty,
  iTerm2, WezTerm, Ghostty and foot; other terminals get the bell). Set
  `CRUMB_NOTIFICATIONS=off` to turn it off.

### Other

- The eval suite grows from 11 to 24 outcome-graded scenarios.
- The website uses Next.js 16.4.6.

## 1.4.1 - 2026-11-04

### Use Crumb in your editor

- `crumb acp` offers `crumb auth login` as a terminal sign-in to editors
  that can run one (`auth.terminal`, or the earlier `terminal-auth`), so an
  editor can connect the crumb.elixpo account without leaving it.

## 1.4.0 - 2026-11-04

### Use Crumb in your editor

- `crumb acp` runs Crumb as an Agent Client Protocol (v1) agent, so editors
  such as Zed can use it: answers, reasoning and tool calls with their output
  stream into the editor, tool approvals become the editor's permission
  prompts, a cancel stops the turn, and sessions can be listed, resumed and
  closed. `--approvals` overrides the approval policy. Image and audio
  prompts and editor-provided MCP servers are not supported yet.

## 1.3.0 - 2026-11-04

### Run Crumb as a harness

- `crumb exec --stream-json` prints one JSON event per line while a turn runs
  (text, reasoning, tool steps, file changes, approvals, usage) and ends with
  a `result` event, so harness runners can follow and cancel Crumb like other
  coding agents. Tool output is reported by size only, never by contents.
- `crumb exec --resume <session_id>` continues a saved session, and
  `crumb exec --model <provider>/<model>` picks a configured model for one
  turn without changing `.crumb/agent.json`.
- `CRUMB_EXEC_BASE_URL`, `CRUMB_EXEC_API_KEY` and `CRUMB_EXEC_PROTOCOL` point
  `crumb exec --model exec/<model-id>` at any OpenAI-compatible endpoint for
  one turn; the key is referenced by name and never stored.
- `crumb exec --approvals always-ask|sensitive-only|full-access` sets the
  turn's approval policy from the command line, which the model cannot change.

## 1.2.0 - 2026-10-27

### Use Crumb from other agents

- `crumb mcp serve` offers `crumb_agent`: Claude Code, Codex, or any MCP
  client can hand Crumb a whole task and get back its answer with token
  usage. Crumb's own tool calls follow the user's configured approvals.
- Long tool calls report MCP progress every 15 seconds, so clients keep the
  connection open while a delegated task runs.
- This repository is a Claude Code plugin marketplace:
  `/plugin marketplace add elixpo/crumb.elixpo`, then
  `/plugin install crumb@elixpo`. The plugin connects Crumb's MCP server and
  adds a `crumb` skill, which other skill-loading agents can use as well.

### Agent

- A new read-only `github` tool reads repositories, issues, pull requests and
  their changed files, search results, files at a ref, releases, and Actions
  runs, using existing `gh` or `GH_TOKEN` authentication.
- `read_file` numbers every line it returns, so reported line numbers are
  exact.
- HTTP clients are built on first use, so Crumb's tools register even on a
  system without CA certificates; only calls that need the network fail.

### Packaging

- Linux binaries now run on glibc 2.31 and newer (Ubuntu 20.04, Debian 11,
  RHEL 9); 1.1.0 needed glibc 2.39. The Elixpo `.deb` depends on
  `libc6 (>= 2.31)` to match.
- Homebrew: `brew tap elixpo/crumb https://github.com/elixpo/crumb.elixpo`,
  then `brew install elixpo/crumb/crumb`. WinGet manifests are prepared in
  `packaging/winget/`.
- Weekly CI installs Crumb from the Elixpo APT repository on Ubuntu and
  Debian, and agent evals stop once a run reaches its token budget.

## 1.1.0 - 2026-10-25

### Agent

- The agent keeps working until a task is done: tools stay available after a
  successful call, invalid tool calls are returned to the model, and hitting
  a limit ends with a summary of partial work.
- Narration and answers stream live, alongside tool activity.
- New tools: `search_code` (regex, literal, or file search with line
  numbers), `update_tasks` (a task list the agent must finish or report as
  blocked before answering), and `start_background` / `check_background` /
  `stop_background` (long builds, deploys, and CI watches without blocking
  the turn).
- `spawn_agents` can run helpers with `access: "write"`; every action they
  take goes through the user's approval.
- `ask_user` asks with choices, checkboxes, or text; `jev_decide` gets
  calibrated decisions from Pollinations' Jev model and shows the grant link
  when a key does not allow it.
- Advice about the project is grounded in what it already uses:
  `detect_stack` now reports hosting, Cloudflare bindings, data stores, ORMs,
  and migrations.
- Stated arithmetic is checked before an answer is accepted, and `read_file`
  states the number of lines it returned.
- Rarely used tools load on demand (`load_tools`) and small talk carries no
  tools, which cuts prompt tokens per round substantially.

### Sessions

- Sessions are grouped per folder; `/sessions` browses, resumes, renames, and
  archives them, and `/sessions all` lists every folder.
- Interrupted sessions resume where they stopped: the conversation is saved
  with secrets redacted (`sessions.save_conversation` turns this off), and a
  resumed agent gets a recap of what happened, the interrupted request, open
  tasks, and earlier background jobs.
- `/agents` shows a map of helpers and background jobs, during a turn too.

### Terminal

- Crumb works in any folder with a built-in Pollinations default.
- Any OpenAI-compatible provider, including keyless local servers such as
  Ollama, can run the native harness.
- A more terminal-like composer: the folder appears as a prompt before the
  cursor, Shift+Enter (or Ctrl+J) inserts a new line, `/terminal-setup`
  enables Shift+Enter in VS Code, footer items explain themselves when
  clicked, and the completion menu sits directly above the composer.
- Streaming no longer times out on long answers, chat requests are retried
  before the first byte, and the transcript scrolls smoothly during a turn.

### Packaging and website

- Elixpo's `.deb` packages are now versioned `<version>-1~elixpo1`, so the
  official Debian package of the same version takes precedence once
  available.
- Fixed the website returning HTTP 500 on every page after the Next.js 16.4
  upgrade, which also broke `crumb auth login`.
- Added end-to-end agent evaluations in `evals/`.

## 1.0.4 - 2026-10-21

- Added a `debian` build profile that uses the system SQLite library and
  environment-variable credentials, and compiles without remote Sigstore
  verification, so Crumb builds from Debian-packaged Rust crates.
- Moved the official Debian source packaging to Salsa; release tarballs no
  longer ship a `debian/` directory.
- Upgraded the website to Next.js 16.

## 1.0.3 - 2026-10-19

- Added `amd64` and `arm64` Debian packages to protected releases.
- Added SHA-256 checksums, Sigstore bundles, and build-provenance attestations
  for each Debian package.
- Documented the separate paths for Elixpo APT distribution and official
  Debian archive sponsorship.

## 1.0.2 - 2026-10-19

- Added manually authorized cross-platform GitHub Releases with checksums,
  SPDX SBOMs, Sigstore signatures, and build-provenance attestations.
- Added checksum-verifying one-line installers for Linux, macOS, and Windows.
- Defined Crumb as Elixpo's self-hosted autonomous Rust agent harness and
  natural-language terminal, powered by Pollinations by default.
- Added the Elixpo Repository Standard 1.0 manifest and public governance,
  contribution, support, conduct, and security policies.
- Replaced repository-local Elixpoo automation with the shared v2 workflow
  callers maintained by `elixpo/agent.elixpo`.

Published versions and artifacts are available from
[GitHub Releases](https://github.com/elixpo/crumb.elixpo/releases).
