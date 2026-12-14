import Link from 'next/link'
import { PlainWords } from '@/app/components/Story'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'MCP servers', description: 'Give Crumb\'s agent tools through the Model Context Protocol, and run Crumb itself as an MCP server.', path: '/docs/mcp', keywords: ['MCP', 'mcp_servers', '/plugins', 'crumb mcp serve'] })

export default function McpPage() {
  return <article>
    <p className="docs-eyebrow">Extending Crumb</p>
    <h1>MCP servers</h1>
    <p className="docs-lede">The <a href="https://modelcontextprotocol.io" target="_blank" rel="noreferrer">Model Context Protocol</a> is a common standard for giving AI agents tools. Any MCP server can become a tool for Crumb&apos;s agent, and Crumb can act as an MCP server for other programs.</p>
    <PlainWords><p>An MCP server is a small program that offers the agent a few tools, such as &ldquo;query this database&rdquo;. You add it to the project, switch it on, and decide which of its tools the agent may use.</p></PlainWords>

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

    <h2 id="enable">Turn it on and grant tools</h2>
    <Code>{'/plugins enable files\n/plugins allow mcp__files__read_file\n/plugins deny mcp__files__write_file'}</Code>
    <p>Adding a server turns nothing on by itself. Under <code>sensitive-only</code> and <code>always-ask</code>, MCP tools ask for approval unless you grant them; local servers count as running a program, HTTP servers as network access. See <Link href="/docs/permissions">Approvals</Link>.</p>

    <h2 id="isolation">How servers are started</h2>
    <p>Local servers start in the project folder with a cleared environment: only <code>PATH</code> (and <code>SYSTEMROOT</code>, <code>WINDIR</code> on Windows) is passed through, so a server never sees your other environment variables or secrets.</p>

    <h2 id="marketplace">From the marketplace</h2>
    <Code>{'/marketplace install crumb/workspace-mcp'}</Code>

    <h2 id="serve">Crumb as an MCP server</h2>
    <p><code>crumb mcp serve</code> runs Crumb as a stdio MCP server, using the project&apos;s <code>.crumb/agent.json</code>. It offers <code>read_file</code>, <code>list_directory</code>, <code>write_file</code> and <code>crumb_agent</code>, which hands a whole request to Crumb&apos;s agent.</p>
    <Callout type="note">Under <code>always-ask</code>, <code>crumb_agent</code> must be listed in <code>permissions.allow_network_tools</code> before other programs can use it.</Callout>
  </article>
}
