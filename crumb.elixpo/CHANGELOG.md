# Changelog

This file records notable public changes to Crumb. What stays compatible between
releases is described in [SUPPORT.md](SUPPORT.md#compatibility).

## 2.10.2 - 2027-01-01

### Changed

- Crumb opens in its own full-screen view by default, with the composer and
  footer pinned at the bottom. `CRUMB_INLINE=1` or `CRUMB_FULLSCREEN=0` keeps
  the inline view, and screen readers always stay inline.
- Scrolling the full-screen transcript is as quick as the terminal's own
  scrollback: wrapped lines are cached, rows that only moved are shifted by
  the terminal and just the rows scrolling into view are written, and a burst
  of wheel notches is drawn once, three lines per notch. `PgUp`/`PgDn` move
  half a screen and `Ctrl+Home`/`Ctrl+End` jump to the oldest line and back
  to the newest. The transcript keeps up to 20,000 lines.
- A resumed session looks exactly like it did live: the request cards with
  their time, each step's output as a block that opens and closes, the
  finished lines and changed files, and every answer in full.
- A finished step shows what it was for, in the model's words, and how it
  ended, such as the exit code, both live and after a resume.
- `/running` and the running view draw helpers, commands and jobs as a tree
  under the main agent.
- The terminal has a new look, the same in full screen, inline and resumed
  sessions: your message after a `❯`, one dot per step coloured by how it
  ended, each step's output folded to one line under it until you open it,
  answers after a `◆`, quieter code frames, one accent colour, a rounded
  composer and a smaller welcome.
- Wheel scrolling in full screen stays in place and draws at most one frame
  every 16 ms, and Crumb no longer asks the terminal for mouse movement, so
  scrolling no longer stalls and jumps.
- A turn rewrites its answer at most once after a check, and the rewrite
  replaces the draft on screen in one step instead of printing it again.
- The footer names the model that writes the answers and measures the
  context against its window; with a pack, that is its coder.

### Added

- `/memory map` shows global and project memory as a tree of scopes, types
  and entries, with when each was last recalled, how often, links, pins,
  taint and stale marks. In a terminal it is a list to move through, and
  Enter shows an entry in full.
- A sub-agent that fails, is stopped or is cut off when Crumb or its session
  ends keeps its brief, steps, changed files, what it was writing and its
  last state on disk, redacted and readable only by you. The main agent can
  pick it up where it stopped with `continue_agent`, you can with
  `/reports continue <id>` or `c` in the running view, and a resumed session
  lists the ones left unfinished. Editors see them as failed or stopped,
  with a `continuable` flag.
- Grok 4.7, DeepSeek V4.1 Flash, Mistral Large 4 and MiniMax M3 join the
  bundled Pollinations models, all free with tool calling.
- VS Code: the chat header shows the lines the chat added and removed, and
  a pin keeps a chat at the top of the history. The open-file chip shows how
  many lines are selected, and the model picker shows full model names and
  what each model takes.

### Fixed

- A project whose `.crumb/agent.json` was written by Crumb 2.0 or earlier
  stayed on Amazon Nova with the footer showing `pack Custom`. Crumb now
  adds the current Pollinations models to it and, when its text routes are
  still the old built-in default, moves it to the Balanced pack
  (`openai/gpt-6.2-sol` for agent turns). Routes you picked are kept.
- An unprompted "I do not identify as …" or "built by a team of inventors
  at Amazon" from a provider model is removed from the answer, including
  the text already streamed to the screen.
- A model that wrote an invented next "User:" turn after its answer no
  longer shows it, and a corrected answer replaces the streamed one in full
  screen instead of appearing twice.
- Tool output appears under the step that printed it, not the next one.
- A resumed session shows what you typed, not the `@file` contents Crumb
  added to it.
- A session whose saved models are missing from the project config runs on
  the project's models instead of failing every turn.
- VS Code: code inside a link's label shows as code instead of "0", and a
  command's card no longer covers the line joining the steps.

## 2.10.1 - 2027-01-01

### Fixed

- Crumb follows rtk's documented host contract for `rtk rewrite`: it passes
  `--` before the command, runs a rewrite only on exit 0 or 3, gives up after
  2 seconds, and skips rewriting when `RTK_DISABLED` is set.
- An answer is no longer sent twice because a check "corrected" a number or
  a word: `2.0 GiB` stays as written when a tool printed `2.0Gi`, and a
  plain word such as "None" is not changed to a tool's "none". Case alone
  is fixed only in names with a digit or symbol, such as `v1.7.2`.
- Crumb stops trying `gh` and authenticated `git` inside the sandbox again
  and again. When one fails there or works outside it, the program name
  (never its arguments) is kept for later turns, and the sandbox note says
  that `git push` or `fetch` needing a login fails there too. The agent is
  also told to reuse results it already verified instead of checking them
  again.

### Changed

- The Discord bot's and relay's WebSocket is behind the `discord-gateway`
  feature, on by default. A build without it still has the Discord
  commands, which say the build has no Discord support instead of
  connecting. CI now checks the Debian feature set.

### Added

- A permission level picked in an editor while a turn runs applies from the
  next action, whether it asks more or less. The sandbox still changes at
  the next turn.
- A corrected answer reaches editors as a revision with the new text in
  `_meta.crumb.corrected`, so they can replace the first answer instead of
  showing both. Other editors still see the labelled corrected answer.
- Steps name what they act on: `search_code` shows its pattern and file
  filter ("TODO in *.rs"), and background jobs, commands outside the
  sandbox and GitHub calls show their command or repository.
- Between tool rounds the agent writes at most one to three short sentences
  on progress, and after a literal answer it mentions a near match (another
  spelling or form of the word) in one line.

- Editors can follow Crumb's retries of an unreachable model. An ACP client
  that sets `_meta["com.elixpo.crumb/retry"]` gets up to ten attempts with a
  backoff capped at 30 seconds, a `_crumb/retry` notification before each
  wait and `_crumb/retry_now` to skip one. The terminal keeps its three
  quick, silent attempts.
- `_crumb/compact` also answers the context estimate before and after
  (`tokensBefore`, `tokensAfter`) and the summary that replaced the turns.
- Resumed sessions show their whole conversation again, steps included.
  Each saved turn's tool calls go into the session's `steps.jsonl` (tool,
  one-line detail, description, outcome, timing, changed files with line
  counts and a redacted preview of the first and last lines of output);
  `session/load` replays them as completed or failed tool calls between
  each message and its answer, and resuming in the terminal prints the
  last 10 turns with one line per step. Turn it off with
  `sessions.save_steps`, or keep steps without output with
  `sessions.save_step_output`.
- Shell commands carry a short description in the model's words ("Run the
  unit tests"), sent to editors as `_meta["com.elixpo.crumb/description"]`
  on the tool call. The VS Code chat shows steps as one row each (tool,
  description, line count) that open to the command and its output, folded
  to the first and last lines; failed commands show their exit code.
- The VS Code chat tells Crumb which file is open in the editor, and which
  lines are selected, with each message, so "what's in this file?" works
  without attaching it. Only the path and line numbers are sent; turn it off
  with `crumb.shareOpenFile`.
- Rewind and fork from any sent message in the VS Code chat: a grey curved
  arrow beside the message opens "Rewind to here" (the conversation goes
  back and the message returns to the box to edit), "Rewind conversation and
  code" (also puts back the files Crumb changed since) and "Fork from here"
  (continues in a new session from that reply; the original stays as it
  was).
- `/fork [N]` in the terminal copies the conversation into a new session,
  leaving out the newest `N` messages, and switches to it.
- ACP: `_crumb/conversation/fork` (`com.elixpo.crumb/fork`), and
  `restoreFiles` on `_crumb/conversation/rewind`
  (`com.elixpo.crumb/rewind-code`).
- The agent checks its own work before it answers: after changing files it
  runs the project's relevant tests, build, type-check or linter, looks at
  screenshots of web and UI work, and looks up facts it is unsure of. It
  fixes what the checks find and never reports failing work as done; the
  answer ends with one short wrap-up of what changed and what was checked.
- When a request is ambiguous, the agent asks one focused question with
  concrete options before it builds, and does not ask what it can find out
  itself.
- A `screenshot` tool takes a PNG of a local dev server, an allowed web page
  or a workspace file with a headless browser already on the machine, and
  shows it to the model. Capturing the whole screen needs
  `screenshots.screen`.
- Each turn's checks are saved to `verification.jsonl` in the session folder
  and sent to editors in the turn's `_meta["com.elixpo.crumb/verification"]`.
- The automatic project check also finds `npm run typecheck`, `check` or
  `lint` scripts and a `make check` target, and runs up to
  `checks.max_rounds` times per turn (3 by default).
- Auto mode: `/permissions auto`, `--approvals auto`, or the `auto` session
  mode (Shift+Tab, ACP mode `auto`). Each action that would ask is checked by
  fixed rules and a separate reviewer model first; cleared actions run with a
  one-line note, the rest still ask. Settings are in `permissions.auto`;
  `/permissions auto log` lists recent decisions. See
  `docs/design/auto-mode.md`.
- `moonshotai/kimi-k3.1-pro`, `z-ai/glm-5.3` and `z-ai/glm-5.3-flash` are
  bundled Pollinations models, for use with `/pack set` as fallbacks.
- A long `run_shell` command can move to the background without being
  restarted: its process and output carry on as a background job and the
  agent's turn goes on. It moves after `background.auto_after_seconds` (120
  by default, 0 turns it off), or when you press Ctrl+B, press `b` in
  `/running`, or choose Move to background in VS Code. The model can only
  shorten or turn off the automatic move for one command, with
  `background_after_seconds`. See `docs/guides/background-commands.md`.
- ACP method `_crumb/background` moves a running command (an item with
  `backgroundable: true` in `_crumb/running`) to the background.
- Background jobs record who stopped them, how they ended, how long they ran
  and their last lines. You get one status line when a job ends, and the
  agent's next turn learns that you stopped a job so it does not assume it
  succeeded.

### Changed

- Ctrl+B during a turn moves the running shell command to the background
  when there is one; with none it backgrounds the whole turn, as before.
  `/background` still backgrounds the turn.
- Stopping a job or command from VS Code shows its final status (who
  stopped it, how it ended, its last line), and a stopped command in
  `/running` and `_crumb/running` says the same in its activity.
- VS Code: the message box controls sit in two rows with every label in
  full: attach, commands, the open file and attached context with the cache
  timer and context use, then permission, mode, model, effort, agents,
  memory, tools and a round send button. A chip names the open editor's file;
  clicking it attaches that file to the next message.
- VS Code: typing `@` lists workspace files in a popup above the message box
  (open editors first, secret files never listed), and `/` commands use the
  same popup; attached files and the open file have a × to remove them; the
  agents, memory and tools icons moved to the first row; the context ring is
  coloured by how close compaction is; Send stays disabled for a blank
  message; and the welcome screen offers "Resume last session".
- The `sensitive-only` level is now shown as "Ask if risky" and selected with
  `/permissions sensitive`; `/permissions auto` selects auto mode.
- With a model pack active, every agent turn uses the pack's `coder` model, or
  its `vision` model when the request refers to an image. The cheaper `router`
  model is kept for work without tools, and now also writes the automatic
  compaction summaries.
- The `balanced` pack uses `openai/gpt-6.1-terra` for images, and the text
  routes without a pack are `openai/gpt-6-luna` then `openai/gpt-6.2-sol`.
  Existing installs keep their stored packs: run `/pack reset` to get the new
  defaults.

### Fixed

- Ctrl+B while a shell command waits for approval or auto-mode review now
  moves that command to the background as soon as it starts, instead of
  backgrounding the whole turn.
- Commands that obviously keep running (long `sleep`, dev servers, `cargo
  watch`, `watch`, `tail -f`) move to the background after 5 seconds instead
  of 120, unless `background.auto_after_seconds` is 0; the agent is told to
  start them with `start_background` in the first place.
- Replies are shorter by default: the answer comes first, with no preamble,
  restated request or closing offer of more help; greetings and small talk
  get one short line and no emoji unless you use them. An output style you
  picked still decides length and tone.
- A message typed during a turn shows as one compact line, such as
  `↳ queued · fix the test` or `↳ added to current work · …`, instead of a
  full-width bar with an empty `◇` line above it. A message the turn did
  not read before its last step says so and runs next, once, instead of
  looking like it was answered twice.
- A turn moved to the background now says when it ends, with its reply (or
  the first lines and `/jobs reattach <id>`), and a background job that ends
  while you are at the prompt prints its status line above the prompt right
  away instead of at the next turn.
- The agent sees turns you moved to the background, with their ids and
  states, and `check_background` reads one with `turn`; asking for a job
  that does not exist lists the jobs and turns that do.
- The next turn no longer prints a raw `warning: local A2A is unavailable`
  while a background turn holds the A2A runtime; any A2A notice is one quiet
  line, once.
- A revised answer that only says "ready when you are" no longer replaces
  the draft that answered your question; the draft is kept.
- Context usage after `/compact` or an automatic compaction shows what the
  conversation really holds now (summary, kept turns and the fixed prompt)
  instead of a flat 16%, and the next provider count replaces it rather than
  keeping the older, higher number.
- Slash command notices such as `/compact`'s `◇ Summarising earlier turns…`
  get the same left gutter inline as in full screen, instead of starting at
  the terminal's edge.

## 2.9.2 - 2026-12-28

### Added

- The agent can read images, PDF, Word, Excel, PowerPoint, OpenDocument, EPUB
  and RTF files from the workspace. PDF reading needs poppler, which the
  installers and packages now bring in.
- The agent can type into a background job it started, after asking.
- `/agents` opens a live window of what is running, and terminal sessions can
  message each other.
- A task that is still making progress continues past the step limits, up to
  `limits.max_turn_tokens` (2,000,000 by default; 0 turns this off). It stops
  when it keeps repeating itself, and then says what is left.
- The input box stays in place while the agent works.
- Plain sentences reach the agent without a leading `:`.

### Fixed

- Keys typed before an approval prompt appears no longer answer it.
- The automatic check after edits is skipped when its tool cannot start, such
  as `tsc` without `node`, instead of sending the agent to fix it.
- An empty final reply no longer prints every tool result of the turn.
- Model, pack and effort changes made while the agent works apply from its
  next model request, in the terminal and the editor, without a reload.
- A workspace's first session adds `.crumb/.gitignore`, so Crumb's local
  files are not committed.

### Changed

- `sensitive-only` mode now also asks before destructive commands that are
  chained or quoted (`ls;rm`, `sh -c '...'`), `find -delete`, and git commands
  that publish or discard work, such as `git restore` and `git branch -D`.
- It no longer asks for a command only because it mentions `/etc`, `/usr` or
  `/bin`, for `chmod` that is not recursive, or for a plain `curl` or `wget`
  download. Uploads and downloads piped into a shell still ask.
- The permission levels are now named Ask first (the default), Auto and
  Unrestricted. The old setting values still work.
- Editors can choose the permission level for a session, unless `crumb acp`
  was started with `--approvals`.
- Auto now says so when there is no sandbox and commands run unconfined.
- A command you approve to run outside the sandbox now gets your environment
  (token variables still removed), so `git push` and `gh` find your sign-in.
  Crumb asks for it when they cannot sign in inside the sandbox.
- Crumb no longer narrates each tool round.
- Later turns remember the folders Crumb ran commands in, the branches it
  pushed or switched, the build and test commands that passed and what needed
  to run outside the sandbox, so it does not work them out again.
- VS Code: chat icons are white on dark themes (the theme's text colour on
  light ones) and sized to the text, and chat text shares one left margin.
- VS Code: larger composer controls and reply buttons, roomier lines, commands
  in orange, and the context ring shows before the first reply.

## 2.9.1 - 2026-12-27

### Security

- [GHSA-gj36-vfq7-r6hh](https://github.com/elixpo/crumb.elixpo/security/advisories/GHSA-gj36-vfq7-r6hh).
  Linux: sandboxed agent commands can no longer open Unix sockets, which let
  them reach services outside the sandbox such as the user's systemd, Docker or
  an SSH agent. Commands that need one must run through
  `run_shell_outside_sandbox`, which asks first. Building Crumb on Linux now
  needs the libseccomp headers (`libseccomp-dev`).

### Added

- Opt-in `incident-postmortem` and `i18n-extraction` skills.

## 2.9.0 - 2026-12-27

Includes the 2.8.0 changes below, which were not released separately.

### Added

- `crumb trust` adds, lists and removes trusted folders.
- A compatibility promise for 2.x in SUPPORT.md, and a threat model and
  compromised-release plan in SECURITY.md.
- Install, upgrade, rollback and uninstall tests on five platforms.

### Changed

- **Breaking:** `crumb exec`, `acp`, `mcp serve`, `skill run` and piped input
  no longer use a project's hooks, checks, MCP servers, harness, optimizers,
  permissions, added directories, providers or models until the folder is
  trusted. `crumb jobs tick` and `run`, `crumb research run` and
  `crumb discord serve` refuse to run in an untrusted folder. Run
  `crumb trust` once in each project that needs them, or pass `--trust-workspace-config` to
  `crumb exec`. Scripts and CI can set `CRUMB_TRUSTED_WORKSPACE` to the
  project folder. In a folder without its own config, the detected post-edit
  check is also off until the folder is trusted. The interactive terminal is
  unchanged.

## 2.8.0 - 2026-12-26

- The built-in model packs and media routes are published in
  `crates/crumb-cli/assets/model-policy.json`, which other apps can fetch by
  release tag; a weekly check fails when a first choice leaves the
  Pollinations catalogue (#581).
- The eval suite grew from 32 to 47 scenarios (#300).
- The installers mention `crumb connectors detect` (#665).
- The editor guide lists plans, custom slash commands and modes, which
  `crumb acp` already sends (#653).

## 2.7.0 - 2026-12-26

- `crumb exec --attach <file>` and ACP image and audio blocks send files to
  models that take them (#579).
- `crumb mcp serve` acts on `notifications/cancelled` while a call is running
  (#567).
- A locked or unresponsive system keyring no longer hangs Crumb: it gives up
  after 30 seconds and says to unlock it or use an environment credential.
- Shell commands run when input is piped and there is no terminal to measure.
- VS Code: in a multi-root workspace you choose the folder Crumb works in.
- `/reasoning on` keeps each step's model reasoning as a collapsed block in the
  transcript; off by default and never saved (#485).
- `/theme` switches between the default, dim, high-contrast and colour-blind
  palettes; `CRUMB_THEME` overrides the saved choice (#482).
- Ctrl+B moves your running turn to the background.
- `/queue` opens a panel to edit, delete, reorder, clear or send queued
  follow-ups; `/queue edit N` and `/queue drop N` work inline (#518).
- New `session_start` and `user_prompt_submit` hooks; the latter can block a
  prompt (#484).
- The VS Code extension is published as `elixpo.crumb-agent`.
- The installer's launch hint works when a path contains spaces.
- Updated Rust dependencies, including `rustls`, `tokio` and `rustix`, and the
  extension's development dependencies with open security alerts.
- Evals: eight more outcome-graded scenarios, `--list`, new files are detected
  after they are staged or committed, and the secret scenario fails on a copy
  into any file.
- Session exports and session details include each role's provider and model.
- Web search and Jev decisions are offered only when the session's models use
  Pollinations, and the memory summary on exit uses the session's model.
- Session token totals include subagents, compaction summaries and the memory
  summary on exit; their turn counts include only your turns.
- Session details say when a model's context window is not declared.
- Subagents can propose memory entries, which always wait for your review.
- Web or MCP content read by a subagent, carried in pull request comments, or
  sent by another agent now keeps later memory proposals from being
  auto-accepted.

## 2.6.0 - 2026-12-26

- Discord: your own DMs are answered directly, and replies no longer mention
  drafts, rules or message ids.
- `crumb discord post CHANNEL_ID TEXT` sends a message from the terminal to a
  channel listed in `discord.json`.
- `crumb discord serve` no longer stops answering after a message: its
  notices from background threads were blocked on the output lock.
- `crumb discord serve` turns no longer fail with "Ctrl-C signal handler
  already registered": the bot and the agent share one handler.
- The Discord bot has no slash commands: mention it or DM it. Commands it
  registered earlier are removed when it next connects.
- Groundwork for linking a Discord account, so that mentioning someone else's
  self-hosted bot runs on your own Crumb. It is off by default and not
  available yet.
- Sessions now keep the tokens each provider and model reported for the main
  agent's turns, and the session details show the totals.
- Helper agents now get the same approved memory as the turn that starts them.
- Each session keeps its own models. `/model use`, `/pack use`, `/pack set`
  and `/effort use` change only the current session, resuming a session
  restores its choice, and `/model save` makes it the project default.
- The native agent now runs providers that use the OpenAI Responses or
  Anthropic Messages APIs, not only chat completions. Set a provider's
  `protocol` to `responses` or `anthropic`.
- The built-in packs use newer models that need no paid credit. `/pack` shows
  the model behind each role, `/pack set` changes one, with its own reasoning
  effort, and `/pack reset` restores the built-in packs.
- The native agent now keeps more earlier work for models that declare a large
  context window: more conversation history, more recent tool results in full,
  and longer excerpts of older ones. Smaller and undeclared windows are
  unchanged. Lower `limits.max_context_tokens` to spend fewer tokens.
- Subagents get 24 model rounds, 48 tool calls and 256 KiB of tool output
  instead of 4, 8 and 16 KiB. Set `limits.max_subagent_steps` and
  `limits.max_subagent_tool_calls` to change them.
- Every on/off `CRUMB_*` variable is read the same way: `0`, `off`, `false`
  and `no` mean off, in any case. `CRUMB_PLAIN`, `CRUMB_SCREEN_READER` and
  `CRUMB_REDUCED_MOTION` no longer treat `off` or `OFF` as on (#417).

## 2.5.0 - 2026-12-25

This release covers the 2.0 and 2.5 milestones. There is no separate 2.0
release.

### Contracts for chat.elixpo

All five are new since 1.9.0, and 1.9.0 readers of `--stream-json` keep
working.

- Stream events: `protocol: 1` (see Headless mode).
- Hosted-mode flags and the stdin approval and answer messages (see Hosted
  mode).
- Session file: `format: "crumb-session"`, `version: 1`, with an optional
  `session.workspace.git_remote`. See `docs/reference/session-file.md`.
- Skill format v1. See `docs/reference/skill-format.md`.
- Sign-in API: the `crumb chat login` device flow,
  `https://chat.elixpo.com/api/crumb/v1` and the `chat/` provider.

### Security

- Project settings in `.crumb/` cannot change during an agent turn.
- Scripts that Crumb runs outside the sandbox, such as hook and check
  commands, cannot change during a turn.
- The sandbox no longer makes toolchain `bin` folders writable, and
  automatic checks after edits run inside it.
- Unpacked dependency sources (Cargo registry and git checkouts, Go modules)
  are read-only in the sandbox.

### Terminal

- New commands: `/copy`, `/export`, `/clear`, `/context`, `/style`,
  `/pr-comments` and `/add-dir`. `/help` lists every slash command.
- Fenced code blocks are highlighted by language.
- Queued follow-ups are shown above the composer, and `/queued` lists, edits,
  drops and reorders them.
- Ctrl+F searches the fullscreen transcript.
- One view of running agents, commands and jobs.

### Prompt cache and cost

- Crumb honours Pollinations' prompt-cache retention, `/cache` shows and sets
  it, and the footer counts down how long the cache stays warm.
- `/cost` splits input into cached and uncached.

### Tools, models and platform

- Notebooks are read cell by cell, and a `notebook_edit` tool edits them.
- New hook events: `pre_compact`, `notification` and `sub_agent_stop`.
- `crumb provider add` sets up local models from Ollama, LM Studio, llama.cpp
  and vLLM.
- `crumb connectors detect` finds installed coding agents and recommends a
  setup.
- A GitHub Action that runs Crumb from an issue or pull request comment.

### Editors (ACP and VS Code)

- ACP: session modes, model and effort selection, the task list as a plan,
  custom commands, and `session/load` replay.
- Checkpoints and rewind over ACP, `crumb exec` and `crumb session`.
- VS Code extension source: chat sidebar, approval cards and diff review,
  attachments, pickers, earlier sessions, Checkpoints and Running views, asking
  about a selection, `vscode://` links and a Discord draft inbox. It is
  prepared for the Marketplace and Open VSX but not yet published there.

### Discord

- A self-run Discord bot: `crumb discord`, agent tools, per-channel rules,
  digests and owner-approved replies. See `docs/guides/discord.md`.

### Sharing memory

- `recall_memory` reads the memory index, `propose_memory` and
  `/memory review` add to it, and session-end distillation suggests notes.
- `crumb memory serve` offers memory to other agents over MCP, and memory
  exports to `AGENTS.md` or `CLAUDE.md`.

### Headless mode

These changes to `crumb exec --stream-json` only add fields and events, so
existing readers keep working. They are aimed at `chat.elixpo`, which runs
Crumb in a sandbox and reads this stream.

- `started` is now always the first line and carries `session_id`, `model`
  and `protocol: 1`, so a client can resume even if the process dies
  mid-turn.
- `tool_started`, `tool_output`, `tool_finished` and tool `progress` carry
  the tool call's `id`, so parallel calls to one tool can be told apart.
- `tool_finished` carries an optional `detail`: a short summary of at most
  240 characters, such as `exit 1`, `12 lines` or `+3 -1`. It never
  contains tool output and is left out when the secret scanner flags it.
- New `sources` event before a `web_search` or `web_fetch` call finishes,
  listing the pages it used as `{title, url}`.
- New `artifact` event when the agent writes an `.html` or `.svg` file, and
  `asset` event when it writes an image, video, audio or PDF file. Paths
  are relative to the workspace.
- `result` is always the last line, also after a failure or Ctrl+C, and
  carries `outcome`: `completed`, `cancelled`, `limit` or `failed`.
  `finish_reason` keeps its `stop`/`limit` values. A failed `result` adds a
  short `error` when it is safe to show. `--json` output also gains
  `outcome`.

### Hosted mode

For running `crumb exec` for a person inside a throwaway sandbox (#580).
Without the new flags, `crumb exec` behaves as before.

- `--input-format stream-json` (with `--stream-json`) reads approvals,
  question answers and `cancel` from stdin. Crumb writes
  `approval_required` with `id`, `tool_id`, `name`, `risk`, `title` and a
  redacted `detail`, and `question` for the `ask_user` tool, which is only
  offered with this flag. The launcher answers `allow_once`,
  `allow_session` (this process only, never saved) or `deny`. No answer
  within `--approval-timeout` (default 300 seconds), a closed stdin or a
  malformed line denies; an answer for an id that is not waiting grants
  nothing. stdin cannot change the approval mode.
- `--max-steps`, `--max-seconds` and `--max-output-tokens` end the turn
  with `outcome: limit` and the answer so far.
- `--state-dir <dir>` or `CRUMB_STATE_DIR` turns on hosted mode: state
  lives only in the workspace's `.crumb/` and that folder, the keyring is
  never opened, nothing is written to the home folder, no browser is
  opened, and the workspace config cannot widen the launcher's
  `--approvals`. Copying both folders to a new machine is enough for
  `--resume`.
- Hosted mode does not start the programs the workspace's config names
  (hooks, status line, post-edit check, external harness, MCP servers,
  optimizers), since they run outside the sandbox and the repository may be
  anyone's. A `notice` event (`code: workspace_commands_ignored`) lists
  them. `--trust-workspace-config` runs them; `--allow-remote-mcp` keeps
  only remote MCP servers.
- Hosted mode also sends every model request to the launcher's `exec/`
  provider and reads no credential but `CRUMB_EXEC_API_KEY`: the
  workspace's providers, model routes and packs are ignored and listed in
  a `workspace_providers_ignored` notice, and `web_search` is not offered.
  `--trust-workspace-config` uses them.
- `--stream-json` writes a new `sandbox` event after `started`, with
  `available`, `mechanism` and `policy`. In hosted mode without an OS
  sandbox, shell tools are refused with a clear tool error unless the mode
  is `full-access` or `--allow-unconfined` is given.

### Sessions

- `crumb session export <id>` saves one session to an owner-only JSON file,
  and `crumb session import <file>` adds it to the current folder under a
  new id, ready for `crumb --resume`. The file holds the redacted
  conversation, journal, task list, model and git position, never keys,
  tokens or settings, and writes the workspace and home folders as `.` and
  `~`. An import cannot change permissions, settings, hooks or tools. The format is version 1 and stays
  a draft until chat.elixpo confirms it; see `docs/reference/session-file.md`.
- `crumb --teleport <file | - | https://…>` imports a session file and
  continues it at once. Downloads are HTTPS only, capped at 32 MiB, and send
  no credentials. When the session names another git branch, Crumb offers to
  fetch and switch to it, and only does so after you answer `y`.
- `crumb session open --vscode <id>` and `/session vscode [id]` open a
  session in the VS Code extension through a `vscode://` link.

### chat.elixpo

- `crumb chat login` signs in to chat.elixpo with a device code, so Crumb
  can use the models of your chat.elixpo plan and charge your credits.
  `crumb chat status`, `models`, `sessions` and `logout` show the plan and
  credits, refresh the model list, list your code sessions and sign out.
  The token is kept in the OS keyring (or an owner-only file in
  `~/.crumb/chat-elixpo`), sent only to `https://chat.elixpo.com`, and hidden
  from agent commands.
- A `chat/` provider appears in `/model` once you are signed in. It is never
  the default; Pollinations stays the default. Running out of credits, a
  model that needs a higher plan, a key's spending limit, a request over
  4 MiB, a failed upstream provider and rate limits each get their own
  message. An expired sign-in is deleted; an error inside an answer's
  stream fails the answer and never signs out.
- `crumb --teleport <chat session id>` fetches a chat.elixpo session and
  continues it here, and shows the session summary after every import.
- Pollinations-compatible providers now wait for `Retry-After` before
  retrying a 429, and accept tool calls streamed whole.

### Skills

- Skill format v1, a skills and plugins catalogue on the site, and 21 MIT and
  Apache-2.0 skills from open-source collections.
- Skill discovery. Crumb finds skills in `.crumb/skills/<name>/SKILL.md` and
  `~/.crumb/skills/<name>/SKILL.md` without `/skills add`, next to registered,
  marketplace and built-in skills. The native agent sees a short list of
  names and descriptions each turn and reads a skill with the new read-only
  `load_skill` tool. Project skills win over user, registered and built-in
  skills of the same name. Skills written during a turn are offered from the
  next turn. `"skill_discovery": {"auto_discover": false}` in
  `.crumb/agent.json` turns it off.
- `/skills` shows each skill's source, the skills it hides and the folders
  it skipped; `/skills show <name>` prints a skill.
- `@skill:<name>` also finds discovered project and user skills.

#### Changed skill behaviour

- Built-in skills without routing words, such as `performance-profile`,
  `docs-maintainer` and `release-readiness`, are no longer added to every
  turn once turned on. The agent loads them when they fit, or you name them
  with `@skill:<name>`.
- The `skill-authoring` skill creates skills in `.crumb/skills/<name>/` or
  `~/.crumb/skills/<name>/` following the skill format.

### Memory

- Memory moved to one store in `~/.crumb/memory/` (#647). The first time
  Crumb reads memory it moves the old `MEMORY.md` files into it, once, and
  says how many entries moved. The old files are kept and no longer written.
  Entries that look like secrets are refused and counted, never printed.
- `/memory remember` saves to the store, to the project in a git checkout or
  globally with `global`. It marks instructions as rules and the rest as
  facts. `/memory show`, `forget`, `inspect`, `replace`, `tag`, `untag`,
  `search` and `status` work on the store too.
- `/memory compact`, `conflicts`, `resolve` and `repair` are retired; they
  worked on the old files only.

#### Migration and import

- `crumb memory migrate [--dry-run]` moves the old memory files by hand, or
  shows what would move.
- `crumb memory import [--from claude|agents|cursor|windsurf|all] [--dry-run]`
  turns `CLAUDE.md`, `AGENTS.md`, Cursor and Windsurf rules and Claude Code's
  auto memory into memory proposals for the project (#647). Nothing is active
  until you accept it with `/memory review`; secrets are refused and the
  files are never changed.
- Compaction also proposes up to 3 memories from the same summary request,
  marked tainted when the session used web, MCP or Discord content.
  `/memory distill off` turns it off with the session-end pass.

### Research loops and network limits

- Research loops (#663): `crumb research run [--spec research.md]
  [--background]`, `status`, `stop` and `log`, and `/research` in the
  terminal. A Markdown spec names the only files the agent may edit, an
  experiment command, a metric regex, a goal and budgets. Crumb runs a
  baseline, then one agent turn and one sandboxed experiment at a time,
  commits improvements on a research branch with the metric in the message,
  restores everything else, logs each run to `research/<branch>/results.tsv`
  and writes a summary with a sparkline. It runs unattended without turning
  approvals off: writes outside the editable files are refused, only the
  spec's command is pre-approved, every other privileged tool is denied, and
  the spec is fixed at start. See `docs/guides/research-loop.md`, which also
  covers running karpathy/autoresearch.
- A built-in `research-loop` skill, off by default, that every loop turn uses.
- The agent sandbox can block outgoing network connections
  (`__sandbox-exec --no-network`: Landlock on Linux 6.7+, Seatbelt on macOS).
  Research loops use it unless their spec sets `network: true`. The loop
  reports whether network-off is actually enforced on the machine (older
  Linux kernels cannot block it) and warns in its status and summary when it
  is not; `require_network_off: true` makes it refuse to start instead.
- `permissions.network` limits where agent shell commands and background
  jobs can connect (#489). `"any"` is the default and changes nothing;
  `"none"` blocks outgoing connections; `"allowlist"` allows only the hosts in
  `allow` (`host`, `*.domain` or an IP, with an optional `:port`) through a
  proxy Crumb runs on `127.0.0.1` for the session. The proxy checks the
  CONNECT host, the Host header for plain HTTP and the TLS server name, and
  refuses names that resolve to private, loopback, link-local or cloud
  metadata addresses unless that address is listed. Landlock (Linux 6.7+)
  allows outgoing TCP only to the proxy port, and Seatbelt on macOS only to
  `localhost` on that port, so tools that ignore proxy variables fail.
  `/permissions` shows the mode, the allowed hosts, the destinations refused
  this session and whether the machine enforces it, saying "not enforced"
  when it cannot; `/permissions network …` changes it, and models cannot.
  UDP and DNS stay open on Linux, and Windows is not enforced. See
  `docs/guides/agent-network.md`.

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
