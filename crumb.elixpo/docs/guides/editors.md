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
| Sessions | Yes | `session/new`, `session/load` (replays the saved conversation), `session/resume`, `session/list`, `session/close`, `session/cancel` |
| Sign-in | Yes | A browser sign-in method, plus a terminal method (`crumb auth login`) when the editor supports terminal auth |
| Plans | Not yet | Crumb does not send `plan` updates. Coming in the next release (PRs #556 and #570). |
| Slash commands | Not yet | Crumb does not send `available_commands_update` yet, so editors show no Crumb `/` commands. Coming in the next release (PRs #556 and #570). |
| Modes and model pickers | Not yet | No session modes or config options; `session/set_mode` is not implemented. Coming in the next release (PRs #556 and #570). |
| Images and audio in prompts | Yes, when the model takes them | `image` blocks (PNG, JPEG, GIF, WebP) and `audio` blocks (WAV, MP3), up to 5 of at most 10 MiB, kept under `.crumb/artifacts/`. `promptCapabilities` says what the current model takes. |
| MCP servers from the editor | No | Ignored with a warning. Put MCP servers in the project's `.crumb/agent.json`. |

Crumb runs its own tools inside its own permissions and sandbox. It does not
use the editor's file system or terminal methods.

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

- **Works (from Crumb's side):** approvals, diffs, session list and load.
  Zed shows ACP permission requests and edit diffs, but its External Agents
  page does not list per-feature support, so how each one looks is
  not confirmed.
- **Not yet:** plans, slash commands, mode and model pickers (not sent yet; coming in the next release, PRs #556 and #570).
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
- **Works (from Crumb's side):** approvals, diffs, sessions. The JetBrains page
  does not describe how permission prompts, diffs or session history appear
  for ACP agents, so the IDE side is not confirmed.
- **Not yet:** plans, slash commands, modes (not sent yet; coming in the next release, PRs #556 and #570).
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

- **Works (from Crumb's side):** approvals and diffs. CodeCompanion's docs say
  its approval modes also apply to ACP agents, and that each tool call is
  summarised in the chat buffer
  ([Agents and tools](https://github.com/olimorris/codecompanion.nvim/blob/main/doc/usage/chat-buffer/agents-tools.md)).
- **Not yet:** plans, slash commands from the agent, modes (not sent yet; coming in the next release, PRs #556 and #570). CodeCompanion's own `/` commands still work in the chat
  buffer.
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
- **Not yet:** plans, slash commands from the agent, `:Avante acp modes`
  and `:Avante acp models` (Crumb offers no modes or model options yet;
  coming in the next release, PRs #556 and #570).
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
- **Not yet:** plans and slash commands. agent-shell can show both, but
  its README says it can only offer the slash commands an agent advertises,
  and Crumb advertises none yet. Coming in the next release (PRs #556 and
  #570).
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
