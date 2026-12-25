import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable, Step, Steps } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Editor integration', description: 'Use Crumb as the coding agent in Zed, JetBrains IDEs, Neovim and Emacs through the Agent Client Protocol.', path: '/docs/editors', keywords: ['Zed', 'JetBrains', 'Neovim', 'Emacs', 'ACP', 'Agent Client Protocol', 'editor agent'] })

const ext = { target: '_blank', rel: 'noreferrer' } as const

export default function EditorsPage() {
  return <article>
    <p className="docs-eyebrow">Automation and editors</p>
    <h1>Editor integration</h1>
    <p className="docs-lede"><code>crumb acp</code> runs Crumb as an <a href="https://agentclientprotocol.com" {...ext}>Agent Client Protocol</a> agent, so editors such as Zed, JetBrains IDEs, Neovim and Emacs can use it as their coding agent.</p>
    <div className="page-intro"><p>Instead of switching to a terminal, you chat with Crumb in your editor&apos;s side panel. It&apos;s the same agent, with the same approvals, sandbox and project settings.</p></div>

    <Callout type="important" title="Not tested yet">None of these setups has been run against <code>crumb acp</code> yet. Each config comes from the editor&apos;s own documentation, linked in its section. If you try one, tell us what worked on <a href="https://github.com/elixpo/crumb.elixpo/issues/653" {...ext}>issue #653</a>.</Callout>

    <h2 id="before">Before you start</h2>
    <ul>
      <li><code>crumb --version</code> must work in a terminal.</li>
      <li>Some editors start agents without your shell&apos;s <code>PATH</code>. If Crumb does not start, use the full path from <code>which crumb</code> as the command.</li>
      <li>Add <code>--approvals always-ask</code>, <code>sensitive-only</code> or <code>full-access</code> after <code>acp</code> to override the project&apos;s approval mode for that editor.</li>
    </ul>

    <h2 id="what-works">What Crumb offers</h2>
    <p>An editor can only show what the agent sends, so this is the most any editor below can do with Crumb today.</p>
    <OptionTable head={['Feature', 'Status']} rows={[
      ['Streaming text, reasoning and tool calls', 'Yes'],
      ['Approvals', <>Yes: Allow, Always allow (when the project allows it) and Reject. Any other answer counts as Reject.</>],
      ['Diffs', 'Yes: file edits carry a diff, before approval when one is needed and after the edit.'],
      ['Sessions', 'Yes: new, load (replays the conversation), resume, list, close and cancel.'],
      ['Sign-in', <>Yes: in the browser, or with <code>crumb auth login</code> in the editor&apos;s terminal when it supports that.</>],
      ['Plans', 'Not yet: coming in the next release (PRs #556 and #570).'],
      ['Slash commands', 'Not yet: Crumb does not advertise any yet. Coming in the next release (PRs #556 and #570).'],
      ['Modes and model pickers', 'Not yet: coming in the next release (PRs #556 and #570).'],
      ['Images and audio in prompts', 'No.'],
      ['MCP servers from the editor', <>No: ignored with a warning. Put MCP servers in the project&apos;s <code>.crumb/agent.json</code>.</>],
    ]} />
    <p>Crumb runs its own tools under its own permissions and sandbox. It does not use the editor&apos;s file system or terminal.</p>

    <h2 id="zed">Zed</h2>
    <Steps>
      <Step title="Add Crumb to Zed's settings"><p>Open Zed&apos;s <code>settings.json</code> and add (<a href="https://zed.dev/docs/ai/external-agents" {...ext}>Zed docs</a>):</p>
        <Code title="settings.json">{`{
  "agent_servers": {
    "Crumb": {
      "type": "custom",
      "command": "crumb",
      "args": ["acp"],
      "env": {}
    }
  }
}`}</Code></Step>
      <Step title="Start a thread"><p>Open the agent panel and choose <strong>Crumb</strong>.</p></Step>
    </Steps>
    <p><strong>Limits:</strong> Zed Agent profiles and Zed Skills do not apply to external agents. MCP servers Zed forwards are ignored by Crumb. Run <code>dev: open acp logs</code> in Zed to see the messages when something fails.</p>

    <h2 id="jetbrains">JetBrains IDEs</h2>
    <p>JetBrains AI Assistant runs ACP agents without a JetBrains AI subscription. Choose <strong>Add Custom Agent</strong> from the AI Chat menu; the IDE creates and opens <code>~/.jetbrains/acp.json</code>. Use the full path to <code>crumb</code> (<a href="https://www.jetbrains.com/help/ai-assistant/acp.html" {...ext}>JetBrains docs</a>):</p>
    <Code title="~/.jetbrains/acp.json">{`{
  "default_mcp_settings": {},
  "agent_servers": {
    "Crumb": {
      "command": "/full/path/to/crumb",
      "args": ["acp"],
      "env": {}
    }
  }
}`}</Code>
    <p><strong>Limits:</strong> ACP agents are not supported in WSL. If your organisation manages AI through JetBrains IDE Services or JetBrains Central, adding a custom agent may be blocked. If the JSON is wrong, the agent does not appear and no error is shown.</p>

    <h2 id="neovim">Neovim</h2>
    <h3 id="codecompanion">CodeCompanion.nvim</h3>
    <p>Define a custom ACP adapter, following the &quot;Creating Custom ACP Adapters&quot; example in the <a href="https://codecompanion.olimorris.dev/configuration/adapters-acp" {...ext}>CodeCompanion docs</a>:</p>
    <Code title="init.lua">{`require("codecompanion").setup({
  adapters = {
    acp = {
      crumb = function()
        local helpers = require("codecompanion.adapters.acp.helpers")
        return {
          name = "crumb",
          formatted_name = "Crumb",
          type = "acp",
          roles = { llm = "assistant", user = "user" },
          commands = { default = { "crumb", "acp" } },
          defaults = { mcpServers = {}, timeout = 20000 },
          parameters = {
            protocolVersion = 1,
            clientCapabilities = { fs = { readTextFile = true, writeTextFile = true } },
            clientInfo = { name = "CodeCompanion.nvim", version = "1.0.0" },
          },
          handlers = {
            lifecycle = {
              setup = function(self) return true end,
              auth = function(self) return true end,
            },
            request = { build_messages = helpers.build_messages },
          },
        }
      end,
    },
  },
  interactions = { chat = { adapter = "crumb" } },
})`}</Code>
    <p>The <code>auth</code> handler skips sign-in, so run <code>crumb auth login</code> in a terminal first. CodeCompanion&apos;s approval modes also apply to ACP agents.</p>

    <h3 id="avante">avante.nvim</h3>
    <p>Add Crumb to <code>acp_providers</code> (<a href="https://github.com/yetone/avante.nvim/blob/main/doc/avante.txt" {...ext}>avante help</a>), then pick it with <code>:AvanteSwitchProvider</code>:</p>
    <Code title="init.lua">{`require("avante").setup({
  acp_providers = {
    ["crumb"] = {
      command = "crumb",
      args = { "acp" },
      env = {},
    },
  },
})`}</Code>
    <p><code>:Avante acp sessions</code> lists Crumb&apos;s sessions. <code>:Avante acp modes</code> and <code>models</code> have nothing to show yet, because Crumb offers no modes or model options. They are coming in the next release (PRs #556 and #570).</p>

    <h2 id="emacs">Emacs: agent-shell</h2>
    <p><a href="https://github.com/xenodium/agent-shell" {...ext}>agent-shell</a> does not document adding an agent by command. This copies the shape of its built-in agents and uses an internal function, <code>agent-shell--make-acp-client</code>, which may change:</p>
    <Code title="init.el">{`(with-eval-after-load 'agent-shell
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
                     :context-buffer buffer))))))`}</Code>
    <p>Then run <code>M-x agent-shell</code> and pick Crumb.</p>
    <Callout type="note" title="Not confirmed">This Emacs config is not from agent-shell&apos;s documentation. Treat it as a starting point.</Callout>

    <h2 id="approvals">Override approvals</h2>
    <p>Add <code>--approvals</code> to the arguments in any of the configs above to override the project&apos;s approval mode:</p>
    <Code>{'"args": ["acp", "--approvals", "sensitive-only"]'}</Code>

    <p>The same guide, with a source link for every claim, is in the repository at <a href="https://github.com/elixpo/crumb.elixpo/blob/main/docs/guides/editors.md" {...ext}>docs/guides/editors.md</a>.</p>
  </article>
}
