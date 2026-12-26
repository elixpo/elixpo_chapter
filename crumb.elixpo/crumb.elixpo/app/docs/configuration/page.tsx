import Link from 'next/link'
import { LATEST_VERSION } from '@/lib/release'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Configuration', description: 'Project settings for Crumb in .crumb/agent.json: permissions, limits, skills, MCP servers, hooks, checks, sessions and the status line.', path: '/docs/configuration', keywords: ['agent.json', '.crumb', 'settings', 'limits', 'config'] })

export default function ConfigurationPage() {
  return <article>
    <p className="docs-eyebrow">Reference</p>
    <h1>Configuration</h1>
    <p className="docs-lede">Project settings live in <code>.crumb/agent.json</code>. Crumb looks for it in the current folder and its parents, and reads it again before every request, so changes apply right away.</p>
    <div className="page-intro"><p>You don&apos;t need this file to use Crumb. Without one, sensible defaults apply. Add one to a project when you want to change something for everyone who works on it.</p></div>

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
      [<code key="11">status_line</code>, 'Your own command for the footer.', <a key="l" href="#status-line">Below</a>],
      [<code key="12">additional_directories</code>, 'Folders outside the project the agent may use in every session.', <Link key="l" href="/docs/permissions#add-dir">Extra directories</Link>],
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

    <h2 id="status-line">Status line</h2>
    <p>Set <code>status_line.command</code> to show your own text in the footer, in place of the context meter. Pack, mode and effort stay on the right.</p>
    <Code title=".crumb/agent.json">{`{
  "status_line": { "command": "~/.crumb/status.sh" }
}`}</Code>
    <p>Crumb runs the command with <code>sh -c</code> (<code>cmd /C</code> on Windows) in the current folder and writes a JSON object to its stdin:</p>
    <Code title="stdin">{`{
  "cwd": "/home/you/app",
  "workspace": "/home/you/app",
  "model": { "id": "openai-fast", "display_name": "Balanced Crumb" },
  "mode": "auto",
  "effort": "default",
  "session_id": "…",
  "context_tokens": 12800,
  "context_budget_tokens": 256000,
  "git_branch": "main",
  "version": "${LATEST_VERSION}"
}`}</Code>
    <p><code>session_id</code> and <code>git_branch</code> are <code>null</code> when not known. The first line of stdout is shown. Colour codes (SGR) are kept; every other control character or escape sequence is removed, and the line is cut to the terminal width.</p>
    <p>The command never holds up the terminal. It runs in the background and is stopped after 500 ms. Crumb keeps the last output and runs the command again when a request ends, when you change folder, and otherwise at most every 3 seconds. If the command fails, times out or prints nothing, the default footer comes back without an error. The status line shows in the full-screen view only.</p>
    <Callout type="note">The status line is your own command, run in your normal terminal environment like a shell prompt. It is not an agent tool: it does not go through the agent sandbox or ask for approval. A project&apos;s <code>.crumb/agent.json</code> only takes effect in a folder you have trusted.</Callout>

    <h2 id="secrets">Secrets in configuration</h2>
    <p>Configuration never contains a secret itself. Credentials are references: <code>env:NAME</code> reads an environment variable, and <code>keyring:SERVICE/ACCOUNT</code> reads your operating system&apos;s keychain.</p>

    <h2 id="user-data">Per-user data</h2>
    <p>Things that follow you across projects live under <code>~/.crumb/</code>: user-scope marketplace installs, persona profiles, approved memory and the session index.</p>

    <h2 id="instructions">Project instructions</h2>
    <p>Crumb also follows <code>AGENTS.md</code> files from the repository root down to the current folder, the cross-tool convention for telling coding agents about a project. <code>CLAUDE.md</code> is used when there is no <code>AGENTS.md</code>. Run <code>/init</code> to have the agent write a starter <code>AGENTS.md</code> from your build files, README and CI config, or merge in an existing <code>CLAUDE.md</code>, <code>.cursorrules</code> or Copilot instructions file. The file is read again on every turn, so the agent follows it right away.</p>
  </article>
}
