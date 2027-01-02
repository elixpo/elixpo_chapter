# Use Crumb in your editor

`crumb acp` runs Crumb as an [Agent Client Protocol](https://agentclientprotocol.com)
(ACP) agent over stdio. Any editor that can start an external ACP agent can use
Crumb as its coding agent. This page covers Zed, JetBrains IDEs, Neovim and
Emacs.

> **Tested: no.** None of the setups below has been run against `crumb acp`
> yet. The config snippets come from each editor's own documentation, linked
> next to each one. If you try one, please report what worked on
> [#653](https://github.com/elixpo/crumb.elixpo/issues/653).

## Before you start

- `crumb --version` must work in a terminal.
- Some editors start agents without your shell's `PATH`. If Crumb does not
  start, use the full path from `which crumb` as the command.
- Optional: `crumb acp --approvals always-ask|sensitive-only|full-access`
  overrides the project's approval mode for that editor.

## What Crumb offers over ACP

This is what `crumb acp` advertises and sends today
([`crates/crumb-cli/src/acp.rs`](../../crates/crumb-cli/src/acp.rs)). An
editor can only show what the agent sends, so this list is the upper limit for
every editor below.

| Feature | Status | Detail |
| --- | --- | --- |
| Streaming text, reasoning and tool calls | Yes | `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update` |
| Approvals | Yes | `session/request_permission` with Allow, Always allow (when the project allows it) and Reject. Anything else the editor answers counts as Reject. |
| Diffs | Yes | File edits carry a `diff`, before approval when one is needed and after the edit. |
| Sessions | Yes | `session/new`, `session/load` (replays the saved conversation: each message, then its steps as completed or failed `tool_call`s with ids `replay-<turn>-<n>`, title, kind, description, output preview and changed files, then the answer), `session/resume`, `session/list`, `session/close`, `session/cancel` |
| Sign-in | Yes | A browser sign-in method, plus a terminal method (`crumb auth login`) when the editor supports terminal auth |
| Plans | Yes | `plan` updates from Crumb's task list |
| Slash commands | Custom commands only | `available_commands_update` lists the project's custom commands. Terminal-only commands are not offered. |
| Modes and model pickers | Yes | Session modes and config options; `session/set_mode` and `session/set_config_option` |
| Images and audio in prompts | Yes, when the model takes them | `image` blocks (PNG, JPEG, GIF, WebP) and `audio` blocks (WAV, MP3), any number of at most 10 MiB each (50 MiB per request by default), kept under `.crumb/artifacts/`. `promptCapabilities` says what the current model takes. |
| Verification of a turn | Yes | The `session/prompt` result's `_meta["com.elixpo.crumb/verification"]`: `{status: passed\|failed\|skipped, checks: [{command, ok}], screenshots: [paths]}`. See [How Crumb finishes work](finishing-work.md). |
| Context use and prompt cache | Yes | `usage_update` with `used` and `size`; at turn end and when a session opens it carries `_meta["com.elixpo.crumb/cache"]` when the session's prompt is cached (see below) |
| Running view and background commands | Yes | `_crumb/running`, `_crumb/stop`, `_crumb/running_output` and `_crumb/background`, which moves a running `run_shell` command to the background. See [Long-running commands and background jobs](background-commands.md). |
| Rewind and edit a sent message | Yes | `_crumb/conversation/rewind {sessionId, messages, restoreFiles?}`, advertised as `_meta["com.elixpo.crumb/edit-message"]`. `messages` are the sent user messages to drop, oldest first; the conversation goes back to before the first. With `restoreFiles: true` (advertised as `_meta["com.elixpo.crumb/rewind-code"]`) Crumb first puts back the files its write tools changed in those turns, as `/rewind` does, and answers `{files: {restored, removed, skipped: [{path, reason}]}}`. A file changed since Crumb edited it is left alone. |
| Fork a conversation | Yes | `_crumb/conversation/fork {sessionId, messages}` → `{sessionId}`, advertised as `_meta["com.elixpo.crumb/fork"]`. The new session holds the conversation up to and including the reply to the chosen message: `messages` are the later sent messages to leave out (empty forks the whole conversation). The source session is not changed; jobs, locks, usage, tasks and file checkpoints are not copied. Open the fork with `session/load`. The terminal has `/fork [N]`. |
| Compaction | Yes | `_crumb/compact {sessionId, focus?}`, advertised as `_meta["com.elixpo.crumb/compact"]`, answers `{message}`, plus `tokensBefore` and `tokensAfter` (Crumb's context estimate) when known and `summary`, the text that replaced the earlier turns, when one was written. |
| Retries of an unreachable model | Yes, when asked for | See [Retries](#retries) below. |
| MCP servers from the editor | No | Ignored with a warning. Put MCP servers in the project's `.crumb/agent.json`. |

Crumb runs its own tools inside its own permissions and sandbox. It does not
use the editor's file system or terminal methods.

### Retries

Crumb retries a chat request that fails before any answer arrives with no
network connection, a timeout, an HTTP 5xx or an HTTP 429. It never retries
other 4xx errors. By default it makes three quick attempts without telling
anyone. An editor that sets
`clientCapabilities._meta["com.elixpo.crumb/retry"]` to `true` in
`initialize` (Crumb advertises the same key) gets, for the main turn's
requests:

- up to ten attempts, waiting 1 s, 2 s, 4 s … and at most 30 s between them,
  or as long as a `Retry-After` header asks, up to 60 s. A provider with its
  own `retry` settings in `.crumb/agent.json` keeps them, and a local server
  keeps the short default.
- a `_crumb/retry` notification before each wait:

  ```json
  {"sessionId": "…", "kind": "offline", "attempt": 2, "maxAttempts": 10,
   "retryInMs": 2000, "status": null, "message": "Pollinations is unavailable"}
  ```

  `kind` is `offline` (no response at all), `server` (5xx), `rate_limited`
  (429) or `timeout`; `attempt` is the attempt about to be made, counted from
  1; `status` is the HTTP status, or `null`. A turn that gets through streams
  on as usual; one whose attempts run out ends with the usual `session/prompt`
  error.
- `_crumb/retry_now {sessionId}`, which ends the current wait at once and
  answers `{}`. `session/cancel` stops the turn, waits included.

Sub-agents, summaries and next-prompt suggestions keep the short, silent
policy. The terminal never asks for retry notices. The VS Code extension
shows them as a card with a countdown, **Retry now** and **Stop**, which
turns into **Try again** when Crumb gives up. The full error goes to the
output channel.

### Prompt cache countdown

After a turn on a model whose prompt is cached, the `usage_update` Crumb sends
at turn end (and when a session opens) carries:

```json
"_meta": {
  "com.elixpo.crumb/cache": {
    "expiresAt": "2027-01-01T00:05:00Z",
    "ttlSeconds": 300,
    "estimated": true,
    "cachedTokens": 12345
  }
}
```

- `expiresAt` (RFC 3339, UTC) is the end of the last turn plus `ttlSeconds`.
  Each request refreshes the provider's cache, so a turn sent before then
  reads the cached prefix cheaply; after it the whole prompt is read again.
- `ttlSeconds` comes from the provider's `cache_ttl_seconds` in
  `.crumb/agent.json` when set (`0` turns the countdown off), from the one
  hour `/cache long` asks for, or otherwise from Crumb's estimate: five
  minutes for Claude and Nova; for OpenAI models, which cache on their own,
  the least OpenAI documents (30 minutes from GPT-5.6, such as
  `openai/gpt-6-luna`, and five minutes for earlier models). A model counts as
  cached when it takes cache markers, when the model catalog prices cached
  input for it, or when its last turn read from the cache.
- `estimated` is `true` for those estimates. Providers do not report
  their cache lifetime, so `false` means it was asked for or configured, not
  confirmed.
- `cachedTokens` is the input the last turn read from the cache; above `0`
  confirms the cache was live.

Usage updates sent during a turn leave the key out; keep the last value. The
VS Code extension shows it as a countdown chip next to the context ring, and
the terminal shows the same countdown in its footer (`cache 4:12`). Once the
cache has run out and the context holds at least 20k tokens, the extension
also shows a card over the message box (how long the chat was idle and how
many tokens the next message reads again) with **Compact first** and **Start
new chat**. Sending a message or dismissing it hides the card.
## Lifetime and session locks

`crumb acp` stops when its standard input ends, which happens when the editor
closes the pipe or exits. A running turn is cancelled first and the session is
saved. If the editor's process can die while the pipe stays open (for example
because a child process inherited it), pass the editor's process id with
`--parent-pid <pid>` or the `CRUMB_ACP_PARENT_PID` environment variable.
`crumb acp` then checks that process every 2 seconds and stops the same way
once it is gone.

| Platform | How the editor's exit is noticed |
| --- | --- |
| Linux | End of input, or the process in `/proc/<pid>` ending. Its start time is compared, so a reused process id does not count. |
| macOS and other Unix | End of input, or the process ending when it is `crumb acp`'s direct parent. |
| Windows | End of input only. |

While a session is open, `crumb acp` holds an exclusive lock on `acp.lock` in
the session's folder (`.crumb/sessions/crumb/<session>/`). The file names the
holder: `{"pid", "parentPid", "startedAt"}`. The operating system releases the
lock when the process ends, however it ends, so a leftover file never blocks.

A `session/load` or `session/resume` for a session another live `crumb acp`
holds waits up to 10 seconds for it to stop. If it is still held, the request
fails with code `-32011` and:

```json
{
  "code": -32011,
  "message": "session is open in another Crumb process (pid 4242)",
  "data": {"_meta": {"com.elixpo.crumb/error": "session_busy", "pid": 4242}}
}
```

`pid` is `null` when the holder could not be read (always on Windows). An
editor can retry a little later, or open a new session. On file systems
without file locks, sessions open unguarded, as before.

## Zed

Zed documents custom ACP agents under `agent_servers` in `settings.json`
([Zed: External Agents](https://zed.dev/docs/ai/external-agents)):

```json
{
  "agent_servers": {
    "Crumb": {
      "type": "custom",
      "command": "crumb",
      "args": ["acp"],
      "env": {}
    }
  }
}
```

Open the agent panel and start a new thread with **Crumb**.

- **Works (from Crumb's side):** approvals, diffs, session list and load,
  plans, custom slash commands, mode and model pickers. Zed shows ACP
  permission requests and edit diffs, but its External Agents page does not
  list per-feature support, so how each one looks is not confirmed.
- **Limits:** Zed may forward its own MCP servers to external agents; Crumb
  ignores them. Zed Agent profiles and Zed Skills do not apply to external
  agents ([source](https://zed.dev/docs/ai/external-agents)). Use
  `dev: open acp logs` in Zed to see the messages when something fails.
- **Tested:** no.

## JetBrains IDEs

JetBrains AI Assistant can run ACP agents, and a JetBrains AI subscription is
not required for them
([JetBrains: Agent Client Protocol](https://www.jetbrains.com/help/ai-assistant/acp.html)).
Custom agents go in `~/.jetbrains/acp.json`. The IDE creates and opens that
file when you choose **Add Custom Agent** from the AI Chat menu. The docs ask
for the full path to the executable in `command`:

```json
{
  "default_mcp_settings": {},
  "agent_servers": {
    "Crumb": {
      "command": "/full/path/to/crumb",
      "args": ["acp"],
      "env": {}
    }
  }
}
```

Replace `/full/path/to/crumb` with the output of `which crumb`.

- **Custom command:** confirmed. The docs show a custom agent as any
  executable plus `args`, so `crumb acp` fits without a plugin.
- **Works (from Crumb's side):** approvals, diffs, sessions, plans, custom
  slash commands, modes. The JetBrains page does not describe how these appear
  for ACP agents, so the IDE side is not confirmed.
- **Limits:** the docs say ACP agents are not supported in WSL, and that when
  an administrator manages AI through JetBrains IDE Services or JetBrains
  Central you may not be able to add a custom agent. If the JSON does not match
  what the IDE expects, the agent does not appear and no error is shown. The
  `default_mcp_settings` block controls MCP servers the IDE offers to agents;
  Crumb ignores those.
- **Tested:** no.

## Neovim

### CodeCompanion.nvim

CodeCompanion supports ACP adapters under `adapters.acp`. Crumb has no
built-in adapter, so define a custom one. This follows the "Creating Custom
ACP Adapters" example in the
[CodeCompanion ACP adapter docs](https://codecompanion.olimorris.dev/configuration/adapters-acp),
with only the names and command changed:

```lua
require("codecompanion").setup({
  adapters = {
    acp = {
      crumb = function()
        local helpers = require("codecompanion.adapters.acp.helpers")
        return {
          name = "crumb",
          formatted_name = "Crumb",
          type = "acp",
          roles = {
            llm = "assistant",
            user = "user",
          },
          commands = {
            default = { "crumb", "acp" },
          },
          defaults = {
            mcpServers = {},
            timeout = 20000, -- milliseconds
          },
          parameters = {
            protocolVersion = 1,
            clientCapabilities = {
              fs = { readTextFile = true, writeTextFile = true },
            },
            clientInfo = {
              name = "CodeCompanion.nvim",
              version = "1.0.0",
            },
          },
          handlers = {
            lifecycle = {
              setup = function(self)
                return true
              end,
              auth = function(self)
                return true
              end,
            },
            request = {
              build_messages = helpers.build_messages,
            },
          },
        }
      end,
    },
  },
  interactions = {
    chat = {
      adapter = "crumb",
    },
  },
})
```

The `interactions.chat.adapter` part makes Crumb the default for every chat,
as shown under "Setting a Default Adapter" in the same docs.

- **Works (from Crumb's side):** approvals, diffs, plans, custom slash
  commands and modes. CodeCompanion's docs say
  its approval modes also apply to ACP agents, and that each tool call is
  summarised in the chat buffer
  ([Agents and tools](https://github.com/olimorris/codecompanion.nvim/blob/main/doc/usage/chat-buffer/agents-tools.md)).
- **Limits:** the `auth` handler above skips sign-in. Run `crumb auth login`
  in a terminal first. The `fs` client capabilities are copied from the
  example; Crumb does not use them.
- **Tested:** no.

### avante.nvim

avante.nvim configures ACP agents with `acp_providers`
([avante.nvim help, `:h avante-acp`](https://github.com/yetone/avante.nvim/blob/main/doc/avante.txt);
[README: ACP Support](https://github.com/yetone/avante.nvim#acp-support)):

```lua
require("avante").setup({
  acp_providers = {
    ["crumb"] = {
      command = "crumb",
      args = { "acp" },
      env = {},
    },
  },
})
```

Select it with `:AvanteSwitchProvider`.

- **Works (from Crumb's side):** approvals, diffs, session load. avante's
  docs say it reloads the saved session when the agent supports session
  loading, and `:Avante acp sessions` lists and resumes an agent's sessions.
  How avante shows permission requests is not documented on those pages, so
  it is not confirmed.
- **Also sent by Crumb:** plans, custom slash commands, modes and model
  options.
- **Limits:** avante buffers pending events without a limit, so very large
  outputs can use a lot of memory (stated in its docs).
- **Tested:** no.

## Emacs: agent-shell

[agent-shell](https://github.com/xenodium/agent-shell) is an ACP client for
Emacs, built on [acp.el](https://github.com/xenodium/acp.el). It ships configs
for a fixed set of agents and lists them in `agent-shell-agent-configs`. Its
README does not document adding an agent by command, so the snippet below
copies the shape of a built-in agent
([`agent-shell-goose.el`](https://github.com/xenodium/agent-shell/blob/main/agent-shell-goose.el)).
It calls `agent-shell--make-acp-client`, which is an internal function and may
change. **Not confirmed.**

```elisp
(with-eval-after-load 'agent-shell
  (add-to-list 'agent-shell-agent-configs
               (lambda ()
                 (agent-shell-make-agent-config
                  :identifier 'crumb
                  :mode-line-name "Crumb"
                  :buffer-name "Crumb"
                  :shell-prompt "Crumb> "
                  :shell-prompt-regexp "Crumb> "
                  :client-maker
                  (lambda (buffer)
                    (agent-shell--make-acp-client
                     :command "crumb"
                     :command-params '("acp")
                     :context-buffer buffer))))))
```

Then run `M-x agent-shell` and pick Crumb.

- **Works (from Crumb's side):** approvals and diffs. agent-shell handles
  `session/request_permission` and tool-call diffs
  ([source](https://github.com/xenodium/agent-shell/blob/main/agent-shell.el)).
- **Also sent by Crumb:** plans and custom slash commands. agent-shell's
  README says it offers the slash commands an agent advertises.
- **Limits:** the config relies on an internal function; see above.
  `agent-shell-agent-configs` accepts functions or alists, per its docstring.
- **Tested:** no.

## Summary

| Editor | Setup source | Custom `crumb acp` command | Tested |
| --- | --- | --- | --- |
| Zed | [Zed docs](https://zed.dev/docs/ai/external-agents) | Confirmed | No |
| JetBrains IDEs | [JetBrains docs](https://www.jetbrains.com/help/ai-assistant/acp.html) | Confirmed (full path) | No |
| Neovim: CodeCompanion | [CodeCompanion docs](https://codecompanion.olimorris.dev/configuration/adapters-acp) | Confirmed | No |
| Neovim: avante.nvim | [avante help](https://github.com/yetone/avante.nvim/blob/main/doc/avante.txt) | Confirmed | No |
| Emacs: agent-shell | [agent-shell source](https://github.com/xenodium/agent-shell) | Not confirmed (internal API) | No |
