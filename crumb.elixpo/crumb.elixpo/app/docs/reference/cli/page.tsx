import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Code, OptionTable } from '../../DocsKit'

export const metadata = pageMetadata({ title: 'CLI reference', description: 'Every crumb subcommand and flag: interactive mode, exec, skill, auth, acp, mcp serve, review, completions and jobs.', path: '/docs/reference/cli', keywords: ['crumb --help', 'crumb exec flags', 'crumb subcommands'] })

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
      [<code key="6">crumb acp</code>, <>Run as an Agent Client Protocol agent for editors. See <Link key="l" href="/docs/editors">Editor integration</Link>.</>],
      [<code key="7">crumb mcp serve</code>, <>Run Crumb itself as an MCP server over stdio. See <Link key="l" href="/docs/mcp">MCP servers</Link>.</>],
      [<code key="8">crumb review export &lt;id|all&gt;</code>, 'Export edit checkpoints so you can review what the agent changed.'],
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
    ]} />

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
