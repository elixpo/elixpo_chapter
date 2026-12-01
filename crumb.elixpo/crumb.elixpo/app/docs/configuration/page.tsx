import Link from 'next/link'
import { PlainWords } from '@/app/components/Story'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Configuration', description: 'Project settings for Crumb in .crumb/agent.json: permissions, limits, skills, MCP servers, hooks, checks and sessions.', path: '/docs/configuration', keywords: ['agent.json', '.crumb', 'settings', 'limits', 'config'] })

export default function ConfigurationPage() {
  return <article>
    <p className="docs-eyebrow">Reference</p>
    <h1>Configuration</h1>
    <p className="docs-lede">Project settings live in <code>.crumb/agent.json</code>. Crumb looks for it in the current folder and its parents, and reads it again before every request, so changes apply right away.</p>
    <PlainWords><p>You don&apos;t need this file to use Crumb. Without one, sensible defaults apply. Add one to a project when you want to change something for everyone who works on it.</p></PlainWords>

    <h2 id="example">A small example</h2>
    <Code title=".crumb/agent.json">{`{
  "permissions": { "mode": "sensitive-only", "sandbox": true },
  "checks": { "after_edit": true },
  "sessions": { "save_conversation": true },
  "limits": { "max_steps": 60 }
}`}</Code>
    <Callout type="note">Unknown keys are rejected, so a typo shows up as an error instead of being ignored.</Callout>

    <h2 id="keys">Top-level keys</h2>
    <OptionTable head={['Key', 'Controls', 'See']} rows={[
      [<code key="1">permissions</code>, 'Approval mode, sandbox, per-tool grants.', <Link key="l" href="/docs/permissions">Approvals</Link>],
      [<code key="2">mode</code>, <><code>auto</code>, <code>negotiate</code> or <code>plan</code>.</>, <Link key="l" href="/docs/permissions#agent-modes">Agent modes</Link>],
      [<code key="3">effort</code>, 'Default reasoning effort.', <Link key="l" href="/docs/slash-commands#agent">/effort</Link>],
      [<code key="4">limits</code>, 'Caps on steps, tool calls, time and output.', <a key="l" href="#limits">Below</a>],
      [<span key="5"><code>providers</code>, <code>models</code>, <code>model_packs</code>, <code>active_model_pack</code></span>, 'Which AI models are used for what.', <Link key="l" href="/docs/pollinations">Pollinations</Link>],
      [<code key="6">skills</code>, 'Local skills and whether they are on.', <Link key="l" href="/docs/skills">Skills</Link>],
      [<code key="7">mcp_servers</code>, 'MCP servers the agent can use.', <Link key="l" href="/docs/mcp">MCP servers</Link>],
      [<code key="8">hooks</code>, 'Your commands before and after tool calls.', <Link key="l" href="/docs/hooks">Hooks</Link>],
      [<code key="9">checks</code>, 'The automatic check after edits.', <Link key="l" href="/docs/hooks#checks">Checks</Link>],
      [<code key="10">sessions</code>, 'Whether conversations are saved.', <Link key="l" href="/docs/sessions">Sessions</Link>],
    ]} />

    <h2 id="limits">Limits</h2>
    <OptionTable head={['Key', 'Meaning', 'Default']} rows={[
      [<code key="1">max_steps</code>, 'Model rounds per request.', '60'],
      [<code key="2">max_tool_calls</code>, 'Tool calls per request.', '120'],
      [<code key="3">max_wall_time_seconds</code>, 'Time per request.', '900 (15 minutes)'],
      [<code key="4">max_context_tokens</code>, 'Conversation size.', '256,000'],
      [<code key="5">max_shell_command_seconds</code>, 'Time for one command.', '300'],
      [<code key="6">max_output_bytes</code>, 'Tool output kept per request.', '1 MiB'],
      [<code key="7">max_file_write_bytes</code>, 'Size of one file write.', '1 MiB'],
      [<code key="8">max_steering_messages</code>, 'Follow-ups you can send during a request.', '8'],
    ]} />
    <p>When a request reaches a limit, the agent stops using tools, summarizes what it finished, and tells you the next step.</p>

    <h2 id="secrets">Secrets in configuration</h2>
    <p>Configuration never contains a secret itself. Credentials are references: <code>env:NAME</code> reads an environment variable, and <code>keyring:SERVICE/ACCOUNT</code> reads your operating system&apos;s keychain.</p>

    <h2 id="user-data">Per-user data</h2>
    <p>Things that follow you across projects live under <code>~/.crumb/</code>: user-scope marketplace installs, persona profiles, approved memory and the session index.</p>

    <h2 id="instructions">Project instructions</h2>
    <p>Crumb also follows <code>AGENTS.md</code> files from the repository root down to the current folder, the cross-tool convention for telling coding agents about a project. <code>CLAUDE.md</code> is used when there is no <code>AGENTS.md</code>.</p>
  </article>
}
