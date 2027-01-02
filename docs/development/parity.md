# Parity matrix

This tracks where Crumb stands against Claude Code, feature by feature, on
both of Crumb's surfaces: the terminal and the VS Code extension (#530). The
goal is no gap on either surface, then going further.

Status:

- ✅ Crumb has it
- 🟡 partial: the note says what is missing
- ❌ missing
- ➕ Crumb only, or Crumb does more

The extension is published as `elixpo.crumb-agent`; its remaining milestones
are in #530. "(runtime)" marks something the extension gets from the agent
behind `crumb acp` without its own interface.

The Claude Code column reflects Claude Code as of mid-2026. When you update a
row, check it against Claude Code's current documentation and say so in the
PR.

## Agent and tools

| Capability | Claude Code | Crumb terminal | Crumb VS Code | Notes |
|---|---|---|---|---|
| Read, list, search and glob files | ✅ | ✅ | ✅ (runtime) | `read_file`, `list_directory`, `search_code`, `glob` |
| Edit and write files with approval | ✅ | ✅ | ✅ | approval card and diff review |
| Shell commands | ✅ | ✅ | ✅ (runtime) | `run_shell`, sandboxed |
| Background shell tasks | ✅ | ✅ | ✅ | `start_background`; the extension's Running view |
| Background your own running turn (Ctrl+B) | ✅ | ✅ | ❌ | |
| Move a running shell command to the background | ✅ | ✅ | ✅ | Ctrl+B, `b` in `/running`, Move to background; automatic after `background.auto_after_seconds` |
| Task list the model keeps | ✅ | ✅ | ✅ | `update_tasks` |
| Task list panel (Ctrl+T) | ✅ | ❌ | ✅ | terminal: #486 |
| Sub-agents, in parallel | ✅ | ✅ | ✅ | `spawn_agents`; `/agents`, Running view |
| Custom sub-agent types | ✅ | ✅ | ✅ (runtime) | `.crumb/agents/*.md` |
| Ask the user a structured question | ✅ | ✅ | ❌ | `ask_user` |
| Web search and fetch | ✅ | ✅ | ✅ (runtime) | |
| Notebook editing | ✅ | ✅ | ✅ (runtime) | `notebook_edit` |
| Plan mode | ✅ | ✅ | ✅ | Shift+Tab cycles modes |
| Reasoning effort | ✅ | ✅ | ✅ | `/effort` |
| Show model reasoning | ✅ | ✅ | ✅ | `/reasoning on` |
| Steer or queue follow-ups during a turn | 🟡 | ➕ | ❌ | `/queue` panel: edit, drop, reorder, send now (#518) |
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
| Attach files and folders with `@` | ✅ | ✅ | 🟡 | the extension attaches files and selections, not folders |
| Paste images | ✅ | ✅ | ❌ | |
| Context usage view | ✅ | ✅ | ❌ | `/context` |
| Compaction, manual and automatic | ✅ | ✅ | 🟡 | `/compact [focus]`; the extension has automatic only |
| Prompt-cache control | 🟡 | ➕ | ❌ | `/cache`, a warm-time countdown and a cost split (#519) |
| Clear the conversation | ✅ | ✅ | ✅ | `/clear`; a new session in the extension |
| Resume sessions | ✅ | ✅ | ✅ (ACP) | `/sessions`, `crumb --resume` |
| Rewind conversation and files | ✅ | ✅ | ✅ | `/rewind`, Esc Esc; the extension rewinds from a sent message's menu |
| Fork a conversation | ✅ | ✅ | ✅ | `/fork [N]`; "Fork from here" on a sent message in the extension |
| Export a session | ✅ | ✅ | ❌ | `/export` |
| Extra working directories | ✅ | ✅ | ❌ | `/add-dir` |

## Terminal experience

| Capability | Claude Code | Crumb terminal | Crumb VS Code | Notes |
|---|---|---|---|---|
| Interrupt a turn (Esc) | ✅ | ✅ | ✅ (ACP cancel) | |
| Multi-line input | ✅ | ✅ | n/a | Shift+Enter, Alt+Enter, Ctrl+J |
| External editor for the prompt | ✅ | ✅ | n/a | Ctrl+G |
| Vim editing | ✅ | ✅ | n/a | `/vim` |
| Expand tool output (Ctrl+O) | ✅ | ✅ | ✅ | |
| Search the transcript | ✅ | ✅ | n/a | Ctrl+F |
| Search input history | ✅ | ✅ | n/a | Ctrl+R, `/history search` |
| Syntax highlighting in answers | ✅ | ✅ | n/a | |
| Themes | ✅ | ✅ | n/a | `/theme` |
| Copy an answer or code block | 🟡 | ✅ | n/a | `/copy` |
| Custom status line | ✅ | ✅ | n/a | `status_line.command` |
| Terminal setup helper | ✅ | ✅ | n/a | `/terminal-setup` |
| Desktop notifications | ✅ | ✅ | ✅ | |
| Suggested next reply | ✅ | ✅ | ❌ | `CRUMB_SUGGESTIONS` |
| Native shell in the same window | 🟡 | ➕ | n/a | Crumb is the shell; Claude Code has `!` commands |
| Complete `/help` and docs | ✅ | ✅ | 🟡 | |

## Permissions and safety

| Capability | Claude Code | Crumb terminal | Crumb VS Code | Notes |
|---|---|---|---|---|
| Approval modes | ✅ | ✅ | ✅ (ACP) | always-ask, sensitive-only, full-access |
| Saved permission choices | ✅ | ✅ | 🟡 | per session, project or user; the extension saves for the project |
| Allow and deny rules by pattern | ✅ | 🟡 | ❌ | saved choices only; no rule language |
| Linux sandbox | ✅ | ✅ | ✅ (runtime) | Landlock; credential stores hidden |
| macOS sandbox | ✅ | ✅ | ✅ (runtime) | Seatbelt |
| Network allowlist for commands | ✅ | 🟡 | 🟡 | `permissions.network`; off by default, Linux needs 6.7+, see [agent-network](../guides/agent-network.md); #489 |
| Credentials kept out of agent commands | 🟡 | ➕ | ➕ | credential-like variables are stripped in every mode |
| Review the agent's edits | ✅ | ✅ | ✅ | `/review`, `crumb review export`; diff review |

## Extensibility

| Capability | Claude Code | Crumb terminal | Crumb VS Code | Notes |
|---|---|---|---|---|
| Custom slash commands | ✅ | ✅ | ✅ | `.crumb/commands/*.md` |
| Skills | ✅ | ✅ | ❌ | `/skill`, `/skills` |
| Plugins and marketplaces | ✅ | ✅ | ❌ | `/marketplace`, `/plugins` |
| Hooks: before and after tools, on stop | ✅ | ✅ | ✅ (runtime) | `pre_tool`, `post_tool`, `on_stop` |
| Hooks: session start and prompt submit | ✅ | ❌ | ❌ | #484 |
| Hooks: compaction, notification, sub-agent stop | ✅ | ✅ | ✅ (runtime) | |
| Output styles | ✅ | ✅ | ❌ | `/style` |
| MCP client (stdio and HTTP) | ✅ | ✅ | ✅ (runtime) | |
| MCP OAuth sign-in | ✅ | ✅ | ❌ | `crumb mcp login`, GitHub device flow |
| MCP management panel | ✅ | ✅ | ❌ | `/mcp` |
| Search an MCP registry | ❌ | ❌ | ❌ | #490 would put Crumb ahead |
| Run as an MCP server | ✅ | ✅ | n/a | `crumb mcp serve` |
| Hosted connectors | 🟡 | ➕ | ❌ | `/connectors`, Pollinations |
| Discord connector | ❌ | ➕ | ➕ | self-run bot; the extension lists drafts (#521) |

## Automation and surfaces

| Capability | Claude Code | Crumb terminal | Crumb VS Code | Notes |
|---|---|---|---|---|
| Headless runs with JSON output | ✅ | ✅ | n/a | `crumb exec --json`, `--stream-json` |
| Scheduled and background jobs | 🟡 | ➕ | ❌ | `/jobs`, `crumb jobs` |
| Git worktrees for parallel work | ✅ | ✅ | ❌ | |
| GitHub app or Action | ✅ | ✅ | n/a | GitHub Action |
| Review pull request comments | ✅ | ✅ | ❌ | `/pr-comments` |
| Editor protocol | ✅ | ✅ | n/a | `crumb acp` (Zed today) |
| VS Code extension | ✅ | n/a | 🟡 | published; milestones in #530 |
| JetBrains plugin | ✅ | n/a | ❌ | after VS Code |
| Voice | 🟡 | ❌ | ❌ | #520 |
| Choice of model provider | 🟡 | ➕ | ➕ | Pollinations by default, any OpenAI-compatible endpoint, model packs |
| Distro packages | ❌ | ➕ | n/a | Debian (in review), APT, Homebrew, Scoop, WinGet |

## Keeping this current

- Every parity PR updates its row in the same PR.
- A new Claude Code feature gets a ❌ row and an issue.
- Rows move to ➕ only when Crumb does something Claude Code does not, not
  when it merely matches.
