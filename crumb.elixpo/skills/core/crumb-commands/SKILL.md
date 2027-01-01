---
name: crumb-commands
description: Explain Crumb CLI input syntax, slash commands, keyboard controls, sessions, memory, model packs, effort, permissions, and configuration. Use when the user asks what a Crumb command or shortcut does or how to control Crumb itself; do not use for ordinary shell-command help.
---

# Crumb Commands

Answer from this reference. Be concise and name the exact command. Never execute a slash command through Bash: Crumb owns `/`, `?`, `:`, and `@` syntax before native-shell routing.

## Input syntax

- Natural text follows the configured router; prefix `:` to force an agent request.
- `/` then Tab completes Crumb commands. `?` is the short form of `/help`.
- `? config` shows the effective session configuration and its sources.
- `@file:<path>` and `@folder:<path>` attach bounded context. `@name` finds files at any depth in the workspace; `~/`, `/` and `../` paths reach outside it when the user types them; quote paths with spaces. `/attach` stays inside the workspace. `/context` explains all inline references; `/attach` and `/detach` manage persistent session context.

## Common questions

- Change permissions: `/permissions ask` (ask before every privileged tool), `/permissions auto` (ask only before risky actions), or `/permissions unrestricted` (never ask). The level is saved for the project and resets per-tool allowances. Only the user can change it.
- Change permissions for this session only: Shift+Tab cycles default, accept-edits, and plan; or `/permissions session default|accept-edits|plan`.
- Work in another folder: `/add-dir <folder>`.
- Change model: `/pack use <id>` or `/model use <provider>/<model>`.
- Change how hard the model thinks: `/effort use light|medium|high|extra high|default`. Show its reasoning: `/reasoning on`.
- Change colours: `/theme <name>`. Vim keys: `/vim`.
- Undo or go back: `/rewind`, or Esc twice on an empty composer. Review edits: `/review`.
- Full-screen view is the default; start Crumb with `CRUMB_INLINE=1` to stay inline.

## Keyboard

- Enter submits, or steers an active turn. Alt+Enter, Shift+Enter, or Ctrl+J adds a new line.
- Tab accepts the dim suggestion, or opens and moves through the `/` and `@` menus.
- Shift+Tab cycles the session permission mode.
- Ctrl+R searches history. Ctrl+G opens the input in the user's editor.
- Ctrl+C cancels. During a turn, Esc clears a typed follow-up, or cancels when nothing is typed.
- During a turn: Enter adds a message to the running work (commands and `@file:` messages wait their turn), Ctrl+Enter queues a follow-up, Up edits the last queued one, Ctrl+B moves the turn to the background, `/queue` opens the queue.
- Attachments: Ctrl+V attaches, Alt+P previews, Alt+X removes.
- Ctrl+O expands or collapses the latest tool output. Inline, long output is folded and Ctrl+O prints it in full; press again for earlier blocks.
- Full screen only: PageUp/PageDown and Ctrl+Home/Ctrl+End scroll; F9 toggles mouse text selection.
- Approval prompt: y or Enter allows once, a always allows this tool, s switches to auto, f to unrestricted, n or Esc denies.

## Agent controls

- `/mode [use auto|negotiate|plan]` inspects or changes execution mode.
- `/pack [use <id>]` shows or switches the router, vision, image-generation, and coder models as one capability pack.
- `/model [use <provider>/<model>]` inspects routes or selects an exact text model.
- `/effort [use light|medium|high|extra high|default]` inspects or changes reasoning effort. Higher effort can consume more provider tokens or credits.
- `/cost` shows provider-reported input/output tokens and the local fallback estimate.
- `/pause`, `/resume`, and `/cancel` control the active turn. `/jobs` and `/background` manage background work.
- `/review` manages Crumb edit checkpoints.

## Sessions, memory, and capabilities

- `/session` manages saved agent sessions; use `list`, `search`, `resume`, `inspect`, `rename`, `archive`, `restore`, `export`, or `delete`.
- `/memory` manages explicitly approved memory; use `show`, `remember`, `forget`, `search`, `inspect`, `tag`, `untag`, `replace`, `compact`, `conflicts`, `resolve`, or `repair`.
- `/skills` lists skills; `load`, `unload`, `add`, and `remove` change their registration or active state.
- `/skill` manages verified packages. `/skill run <publisher/name>[@version] -- <task>` runs only that exact installed and enabled skill; it never installs or enables one implicitly.
- `/tools` lists agent tools. `/permissions` inspects permissions; `allow-network` or `deny-network` control network tools.
- `/plugins` and `/marketplace` manage external capabilities. `/graph` manages bounded local project-graph evidence. `/profile` manages persona profiles.

## Account, shell, and configuration

- `/auth login|status|logout` manages the Crumb account; `/connectors` shows connected services.
- `/config` shows live configuration; `/config provider ...` manages providers and discovery; `/config harness native` selects the native harness.
- `/history` shows native history and `/history search <query>` searches it.
- `/platform`, `/version`, and `/doctor` report system state. `/shell` enters raw native-shell mode. `/exit` exits.

If the user asks for the entire current palette, direct them to `/help`; it is the runtime source of truth and includes build-specific commands.
