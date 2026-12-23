# Parity matrix

This tracks where Crumb stands against Claude Code, feature by feature, on
both of Crumb's surfaces: the terminal and the VS Code extension (#530). The
goal is no gap on either surface, then going further.

Status:

- ✅ Crumb has it
- 🟡 partial: the note says what is missing
- ❌ missing
- ➕ Crumb only, or Crumb does more

The VS Code column is ❌ until the extension ships; its rows follow the
milestones in #530. Anything the extension gets through `crumb acp`
(sessions, approvals, diffs) is marked from the ACP side.

The Claude Code column reflects Claude Code as of mid-2026. When you update a
row, check it against Claude Code's current documentation and say so in the
PR.

## Agent and tools

| Capability | Claude Code | Crumb terminal | Crumb VS Code | Notes |
|---|---|---|---|---|
| Read, list, search and glob files | ✅ | ✅ | ❌ (#530) | `read_file`, `list_directory`, `search_code`, `glob` |
| Edit and write files with approval | ✅ | ✅ | 🟡 | ACP sends diffs; the extension must render them (#530) |
| Shell commands | ✅ | ✅ | ❌ | `run_shell`, sandboxed |
| Background shell tasks | ✅ | ✅ | ❌ | `start_background`, `check_background`, `stop_background` |
| Background your own running turn (Ctrl+B) | ✅ | ❌ | ❌ | #487 |
| Task list the model keeps | ✅ | ✅ | ❌ | `update_tasks` |
| Task list panel (Ctrl+T) | ✅ | ❌ | ❌ | #486 |
| Sub-agents, in parallel | ✅ | ✅ | ❌ | `spawn_agents`; `/agents` map of the team |
| Custom sub-agent types | ✅ | ✅ | ❌ | `.crumb/agents/*.md` |
| Ask the user a structured question | ✅ | ✅ | ❌ | `ask_user` |
| Web search and fetch | ✅ | ✅ | ❌ | |
| Notebook editing | ✅ | ❌ | ❌ | #545; low priority |
| Plan mode | ✅ | ✅ | ❌ | Shift+Tab cycles modes |
| Reasoning effort | ✅ | ✅ | ❌ | `/effort` |
| Show model reasoning | ✅ | ❌ | ❌ | #485 |
| Steer or queue follow-ups during a turn | 🟡 | ➕ | ❌ | `/queued` can list, edit, drop and reorder (#518) |
| Tool-output token filtering | ❌ | ➕ | ➕ | RTK optimiser, `load_tools` deferral |
| Decision support | ❌ | ➕ | ❌ | JEV (`jev_decide`) |
| Talk to other agents (A2A peers) | ❌ | ➕ | ❌ | `/peers`, `/peer`, `send_peer_message` |

## Context, memory and sessions

| Capability | Claude Code | Crumb terminal | Crumb VS Code | Notes |
|---|---|---|---|---|
| Project instructions file | ✅ | ✅ | ✅ (runtime) | `AGENTS.md` and `CLAUDE.md`, root down to cwd |
| `/init` writes the instructions file | ✅ | ✅ | ❌ | |
| Memory commands | ✅ | ✅ | ❌ | `/memory`, plus graph memory (`/graph`) |
| Unified memory across projects and agents | ❌ | ❌ | ❌ | planned objective; to be defined |
| Attach files and folders with `@` | ✅ | ✅ | ❌ | `@file:`, `@folder:` and more |
| Paste images | ✅ | ✅ | ❌ | |
| Context usage view | ✅ | 🟡 | ❌ | the footer shows a meter; per-source breakdown is #548 |
| Compaction, manual and automatic | ✅ | ✅ | ❌ | `/compact [focus]` |
| Prompt-cache control | 🟡 | ➕ | ❌ | `/cache`, a warm-time countdown and a cost split (#519) |
| Clear the conversation | ✅ | ❌ | ❌ | #541 |
| Resume sessions | ✅ | ✅ | ✅ (ACP) | `/sessions`, `crumb --resume` |
| Rewind conversation and files | ✅ | ✅ | ❌ | `/rewind`, Esc Esc |
| Export a session | ✅ | 🟡 | ❌ | `/session export` prints a redacted export; Markdown to a file is #480 |
| Extra working directories | ✅ | ❌ | ❌ | #542 |

## Terminal experience

| Capability | Claude Code | Crumb terminal | Crumb VS Code | Notes |
|---|---|---|---|---|
| Interrupt a turn (Esc) | ✅ | ✅ | ✅ (ACP cancel) | |
| Multi-line input | ✅ | ✅ | n/a | Shift+Enter, Alt+Enter, Ctrl+J |
| External editor for the prompt | ✅ | ✅ | n/a | Ctrl+G |
| Vim editing | ✅ | ✅ | n/a | `/vim` |
| Expand tool output (Ctrl+O) | ✅ | ✅ | ❌ | |
| Search the transcript | ✅ | ❌ | n/a | #491 |
| Search input history | ✅ | ✅ | n/a | Ctrl+R, `/history search` |
| Syntax highlighting in answers | ✅ | ❌ | n/a | #483 |
| Themes | ✅ | ❌ | n/a | #482 |
| Copy an answer or code block | 🟡 | ❌ | n/a | #481 |
| Custom status line | ✅ | ✅ | n/a | `status_line.command` |
| Terminal setup helper | ✅ | ✅ | n/a | `/terminal-setup` |
| Desktop notifications | ✅ | ✅ | ❌ | |
| Suggested next reply | ✅ | ✅ | ❌ | `CRUMB_SUGGESTIONS` |
| Native shell in the same window | 🟡 | ➕ | n/a | Crumb is the shell; Claude Code has `!` commands |
| Complete `/help` and docs | ✅ | 🟡 | ❌ | #551 and #552 close #478 and #479 |

## Permissions and safety

| Capability | Claude Code | Crumb terminal | Crumb VS Code | Notes |
|---|---|---|---|---|
| Approval modes | ✅ | ✅ | ✅ (ACP) | always-ask, sensitive-only, full-access |
| Saved permission choices | ✅ | ✅ | ❌ | per session, project or user |
| Allow and deny rules by pattern | ✅ | 🟡 | ❌ | saved choices only; no rule language |
| Linux sandbox | ✅ | ✅ | ✅ (runtime) | Landlock; credential stores hidden |
| macOS sandbox | ✅ | ✅ | ✅ (runtime) | Seatbelt |
| Network allowlist for commands | ✅ | ❌ | ❌ | #489 |
| Credentials kept out of agent commands | 🟡 | ➕ | ➕ | credential-like variables are stripped in every mode |
| Review the agent's edits | ✅ | ✅ | ❌ | `/review`, `crumb review export` |

## Extensibility

| Capability | Claude Code | Crumb terminal | Crumb VS Code | Notes |
|---|---|---|---|---|
| Custom slash commands | ✅ | ✅ | ❌ | `.crumb/commands/*.md` |
| Skills | ✅ | ✅ | ❌ | `/skill`, `/skills` |
| Plugins and marketplaces | ✅ | ✅ | ❌ | `/marketplace`, `/plugins` |
| Hooks: before and after tools, on stop | ✅ | ✅ | ✅ (runtime) | `pre_tool`, `post_tool`, `on_stop` |
| Hooks: session start and prompt submit | ✅ | ❌ | ❌ | #484 |
| Hooks: compaction, notification, sub-agent stop | ✅ | ❌ | ❌ | #543 |
| Output styles | ✅ | ❌ | ❌ | #544 |
| MCP client (stdio and HTTP) | ✅ | ✅ | ✅ (runtime) | |
| MCP OAuth sign-in | ✅ | ✅ | ❌ | `crumb mcp login`, GitHub device flow |
| MCP management panel | ✅ | ✅ | ❌ | `/mcp` |
| Search an MCP registry | ❌ | ❌ | ❌ | #490 would put Crumb ahead |
| Run as an MCP server | ✅ | ✅ | n/a | `crumb mcp serve` |
| Hosted connectors | 🟡 | ➕ | ❌ | `/connectors`, Pollinations |
| Discord connector | ❌ | ❌ | ❌ | #521 |

## Automation and surfaces

| Capability | Claude Code | Crumb terminal | Crumb VS Code | Notes |
|---|---|---|---|---|
| Headless runs with JSON output | ✅ | ✅ | n/a | `crumb exec --json`, `--stream-json` |
| Scheduled and background jobs | 🟡 | ➕ | ❌ | `/jobs`, `crumb jobs` |
| Git worktrees for parallel work | ✅ | ✅ | ❌ | |
| GitHub app or Action | ✅ | ❌ | n/a | #546 |
| Review pull request comments | ✅ | ❌ | ❌ | #547 |
| Editor protocol | ✅ | ✅ | n/a | `crumb acp` (Zed today) |
| VS Code extension | ✅ | n/a | ❌ | #530 |
| JetBrains plugin | ✅ | n/a | ❌ | after VS Code |
| Voice | 🟡 | ❌ | ❌ | #520 |
| Choice of model provider | 🟡 | ➕ | ➕ | Pollinations by default, any OpenAI-compatible endpoint, model packs |
| Distro packages | ❌ | ➕ | n/a | Debian (in review), APT, Homebrew, Scoop, WinGet |

## Keeping this current

- Every parity PR updates its row in the same PR.
- A new Claude Code feature gets a ❌ row and an issue.
- Rows move to ➕ only when Crumb does something Claude Code does not, not
  when it merely matches.
