import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'MCP servers', description: 'Give Crumb\'s agent tools through the Model Context Protocol, and run Crumb itself as an MCP server.', path: '/docs/mcp', keywords: ['MCP', 'mcp_servers', '/plugins', 'crumb mcp serve'] })

export default function McpPage() {
  return <article>
    <p className="docs-eyebrow">Extending Crumb</p>
    <h1>MCP servers</h1>
    <p className="docs-lede">The <a href="https://modelcontextprotocol.io" target="_blank" rel="noreferrer">Model Context Protocol</a> is a common standard for giving AI agents tools. Any MCP server can become a tool for Crumb&apos;s agent, and Crumb can act as an MCP server for other programs.</p>
    <div className="page-intro"><p>An MCP server is a small program that offers the agent a few tools, such as &ldquo;query this database&rdquo;. You add it to the project, switch it on, and decide which of its tools the agent may use.</p></div>

    <h2 id="add">Add a server</h2>
    <p>List servers under <code>mcp_servers</code> in <code>.crumb/agent.json</code>:</p>
    <Code title=".crumb/agent.json">{`{
  "mcp_servers": [
    {
      "id": "files",
      "transport": "stdio",
      "command": "npx",
      "arguments": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    },
    {
      "id": "docs",
      "transport": "streamable_http",
      "url": "https://example.com/mcp",
      "credential": "env:DOCS_MCP_TOKEN"
    }
  ]
}`}</Code>
    <OptionTable head={['Field', 'Meaning', 'Default']} rows={[
      [<code key="1">id</code>, 'Name for the server; its tools appear as mcp__<id>__<tool>.', 'Required'],
      [<code key="2">transport</code>, <><code>stdio</code> for a local program, <code>streamable_http</code> for a URL.</>, <code key="d">stdio</code>],
      [<span key="3"><code>command</code>, <code>arguments</code></span>, 'Program to start, for stdio servers.', ''],
      [<code key="4">url</code>, 'Server address, for HTTP servers.', ''],
      [<code key="5">credential</code>, <>A reference, never the secret itself: <code>env:NAME</code> or <code>keyring:SERVICE/ACCOUNT</code>.</>, ''],
      [<code key="6">enabled</code>, <>Whether the server starts. Turn it on with <code>/plugins enable</code>.</>, <code key="f">false</code>],
    ]} />

    <h2 id="panel">Manage servers inside Crumb</h2>
    <p><code>/mcp</code> opens a panel with every server in the project and its status: connected (with how many tools it offers), needs sign-in, failed (with the error), disabled, or connecting on the next request. Pick a server with the arrow keys or the mouse and press <kbd>Enter</kbd> for its actions, or use <kbd>l</kbd> sign in, <kbd>o</kbd> sign out, <kbd>e</kbd> enable or disable, and <kbd>x</kbd> remove. Signing in opens your browser. Servers connect at the start of each request, so a change applies from the next one without restarting Crumb. The panel never shows tokens; with a screen reader, or when output is not a terminal, <code>/mcp</code> prints the same list as text.</p>
    <Code>{'/mcp\n/mcp add linear\n/mcp login linear\n/mcp list'}</Code>
    <p>The same commands work outside the terminal as <code>crumb mcp add|login|logout|enable|disable|remove|list</code>.</p>

    <h2 id="enable">Turn it on and grant tools</h2>
    <Code>{'/plugins enable files\n/plugins allow mcp__files__read_file\n/plugins deny mcp__files__write_file'}</Code>
    <p>Adding a server turns nothing on by itself. Under <code>sensitive-only</code> and <code>always-ask</code>, MCP tools ask for approval unless you grant them; local servers count as running a program, HTTP servers as network access. See <Link href="/docs/permissions">Approvals</Link>.</p>

    <h2 id="isolation">How servers are started</h2>
    <p>Local servers start in the project folder with a cleared environment: only <code>PATH</code> (and <code>SYSTEMROOT</code>, <code>WINDIR</code> on Windows) is passed through, so a server never sees your other environment variables or secrets.</p>

    <h2 id="sign-in">Sign in to a hosted server</h2>
    <p>Many services run their own MCP server that you sign in to instead of pasting a token. Add one by name and sign in from your shell:</p>
    <Code>{'crumb mcp add github\ncrumb mcp login github'}</Code>
    <p>Most servers open your browser and come back to Crumb on their own. GitHub shows a short code instead: enter it on <code>github.com/login/device</code> and approve Crumb. It asks for <code>repo</code> and <code>read:org</code>; add the server with <code>--scope public_repo</code> to limit it to public repositories. Sign-ins are kept in your system keyring, never in <code>.crumb/agent.json</code>, and agent commands can&apos;t read them. <code>crumb mcp logout github</code> removes it. <code>crumb mcp list</code> shows which servers are signed in.</p>

    <h2 id="marketplace">From the marketplace</h2>
    <Code>{'/marketplace install crumb/workspace-mcp'}</Code>

    <h2 id="serve">Crumb as an MCP server</h2>
    <p><code>crumb mcp serve</code> runs Crumb as a stdio MCP server, using the project&apos;s <code>.crumb/agent.json</code>. It offers <code>read_file</code>, <code>list_directory</code>, <code>write_file</code> and <code>crumb_agent</code>, which hands a whole request to Crumb&apos;s agent.</p>
    <Callout type="note">Under <code>always-ask</code>, <code>crumb_agent</code> must be listed in <code>permissions.allow_network_tools</code> before other programs can use it.</Callout>
  </article>
}
