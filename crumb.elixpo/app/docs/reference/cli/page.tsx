import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Code, OptionTable } from '../../DocsKit'

export const metadata = pageMetadata({ title: 'CLI reference', description: 'Every crumb subcommand and flag: interactive mode, exec, skill, auth, chat, acp, mcp serve, connectors detect, review, session, completions and jobs.', path: '/docs/reference/cli', keywords: ['crumb --help', 'crumb exec flags', 'crumb subcommands'] })

export default function CliReferencePage() {
  return <article>
    <p className="docs-eyebrow">Reference</p>
    <h1>CLI reference</h1>
    <p className="docs-lede">Everything you can run from your shell. Inside Crumb, use <Link href="/docs/slash-commands">slash commands</Link> instead. <code>crumb --help</code> prints this list for the version you have installed.</p>

    <h2 id="usage">Usage</h2>
    <Code>{'crumb [subcommand] [options]'}</Code>

    <h2 id="subcommands">Subcommands</h2>
    <OptionTable head={['Command', 'What it does']} rows={[
      [<code key="1">crumb</code>, 'Start the interactive terminal in the current folder.'],
      [<code key="2">crumb --resume &lt;session-id&gt;</code>, <>Reopen a saved session. See <Link key="l" href="/docs/sessions">Sessions</Link>.</>],
      [<code key="3">crumb exec [options] &lt;request&gt;</code>, <>Run one agent request and exit. See <Link key="l" href="/docs/exec">Headless mode</Link>.</>],
      [<code key="4">crumb skill &lt;operation&gt;</code>, <>List, install and run skills. See <Link key="l" href="/docs/skills">Skills</Link>.</>],
      [<code key="5">crumb auth login|status|logout</code>, <>Sign in to your crumb.elixpo account so the agent can use Pollinations. See <Link key="l" href="/docs/authentication">Signing in</Link>.</>],
      [<code key="5a">crumb chat login|status|models|sessions|logout</code>, <>Use your chat.elixpo plan: sign in with a device code, see your plan and credits, list the <code>chat/</code> models and your code sessions, or sign out. See <Link key="l" href="/docs/chat-elixpo">Use your chat.elixpo plan</Link>.</>],
      [<code key="6">crumb acp</code>, <>Run as an Agent Client Protocol agent for editors. See <Link key="l" href="/docs/editors">Editor integration</Link>.</>],
      [<code key="7">crumb mcp serve</code>, <>Run Crumb itself as an MCP server over stdio. See <Link key="l" href="/docs/mcp">MCP servers</Link>.</>],
      [<code key="7b">crumb provider add &lt;server&gt; [--url &lt;url&gt;] [--model &lt;model&gt;] [--yes]</code>, <>Set up a model that runs on this machine: <code>ollama</code>, <code>lmstudio</code>, <code>llamacpp</code> or <code>vllm</code>. See <Link key="l" href="/docs/local-models">Local models</Link>.</>],
      [<code key="c">crumb connectors detect [--open] [--json]</code>, <>Find the coding agents on this machine and print the Crumb setup for each. Nothing is read or uploaded; <code>--open</code> passes only the agent names to the connectors page. See <Link key="l" href="/docs/other-agents">Use Crumb with other agents</Link>.</>],
      [<code key="8">crumb review export &lt;id|all&gt;</code>, 'Export edit checkpoints so you can review what the agent changed.'],
      [<code key="8a">crumb session export &lt;id&gt; [-o &lt;file&gt;] [--force]</code>, <>Save one session, with secrets redacted, to an owner-only JSON file (<code>crumb-session-&lt;id&gt;.json</code> by default). See <a key="l" href="#session-files">Session files</a>.</>],
      [<code key="8b">crumb session import &lt;file&gt; [--keep-id]</code>, <>Add a session from such a file to the current folder under a new id, then continue it with <code>crumb --resume &lt;id&gt;</code>.</>],
      [<code key="8c">crumb --teleport &lt;chat session id | file | - | https://…&gt;</code>, <>Continue a chat.elixpo session by its id, or import a session file and continue it at once. See <a key="l" href="#session-files">Session files</a>.</>],
      [<code key="8d">crumb session open --vscode &lt;id&gt;</code>, 'Open a session in the Crumb extension for VS Code.'],
      [<code key="9">crumb completions &lt;shell&gt;</code>, <>Print a completion script for <code>bash</code>, <code>zsh</code>, <code>fish</code> or <code>powershell</code>.</>],
      [<code key="10">crumb jobs list|tick|run &lt;id&gt;</code>, 'Manage scheduled jobs.'],
      [<code key="11">crumb --version, -V</code>, 'Print the version.'],
      [<code key="12">crumb --help, -h</code>, 'Print help.'],
    ]} />

    <h2 id="exec-options">crumb exec options</h2>
    <OptionTable head={['Flag', 'What it does']} rows={[
      [<code key="1">--json</code>, 'Print one JSON result when the request finishes.'],
      [<code key="2">--stream-json</code>, 'Print one JSON event per line while the request runs.'],
      [<code key="3">--resume &lt;session-id&gt;</code>, 'Continue a saved session.'],
      [<code key="4">--model &lt;provider&gt;/&lt;model&gt;</code>, 'Use a configured model for this request only.'],
      [<code key="5">--approvals &lt;mode&gt;</code>, <><code>always-ask</code>, <code>sensitive-only</code> or <code>full-access</code> for this run. See <Link key="l" href="/docs/permissions">Approvals</Link>.</>],
      [<code key="6">--max-steps &lt;n&gt;</code>, 'Stop the turn after at most n model steps. The default is 60, from limits.max_steps in .crumb/agent.json.'],
    ]} />

    <h2 id="session-files">Session files</h2>
    <p>A session file moves one conversation to another machine, for example from a chat.elixpo sandbox to your terminal. Run both commands in the project folder.</p>
    <Code>{'crumb session export crumb-4121-1766400000000\ncrumb session import crumb-session-crumb-4121-1766400000000.json'}</Code>
    <p>The export holds the redacted conversation, the session journal, the task list, the model, and the git branch and commit. It leaves out keys, tokens, settings and the folder's absolute path. Import never replaces an existing session, and the file cannot change permissions, settings, hooks or tools. It refuses files over 32 MiB. <code>-o -</code> prints the file instead of writing it.</p>
    <p><code>crumb --teleport</code> does the import and continues the session straight away. It takes a chat.elixpo session id (after <code>crumb chat login</code>; a file of the same name wins), a file, standard input (<code>-</code>) or an <code>https://</code> link; other schemes are refused. Only chat.elixpo gets your chat.elixpo sign-in; other hosts get no credentials. After the import, Crumb shows the session&apos;s summary. When the session was on another git branch, Crumb asks before it fetches and switches to it.</p>
    <Code>{'crumb --teleport crumb-session-crumb-4121-1766400000000.json\ncrumb session open --vscode crumb-4121-1766400000000'}</Code>

    <h2 id="completions">Shell completions</h2>
    <Code title="bash">{'crumb completions bash > ~/.local/share/bash-completion/completions/crumb'}</Code>
    <Code title="zsh">{'crumb completions zsh > "${fpath[1]}/_crumb"'}</Code>
    <Code title="fish">{'crumb completions fish > ~/.config/fish/completions/crumb.fish'}</Code>
    <Code title="PowerShell">{'crumb completions powershell >> $PROFILE'}</Code>

    <h2 id="files">Files Crumb reads</h2>
    <OptionTable head={['Path', 'Purpose']} rows={[
      [<code key="1">.crumb/agent.json</code>, <>Project settings. See <Link key="l" href="/docs/configuration">Configuration</Link>.</>],
      [<code key="2">AGENTS.md</code>, 'Project instructions the agent follows, from the repository root down to the current folder. CLAUDE.md is used when there is no AGENTS.md.'],
    ]} />
  </article>
}
