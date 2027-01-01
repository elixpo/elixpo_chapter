import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Use Crumb with other agents', description: 'Find the coding agents installed on your machine and get ready-to-paste Crumb setup for Claude Code, Codex, Gemini CLI, OpenCode and Zed.', path: '/docs/other-agents', keywords: ['Claude Code', 'Codex', 'Gemini CLI', 'OpenCode', 'Zed', 'crumb connectors detect'] })

export default function OtherAgentsPage() {
  return <article>
    <p className="docs-eyebrow">Automation and editors</p>
    <h1>Use Crumb with other agents</h1>
    <p className="docs-lede">Already use Claude Code, Codex or another coding agent? Crumb can work alongside it. <code>crumb connectors detect</code> finds the agents on your machine and shows the setup for each.</p>

    <h2 id="detect">Find your agents</h2>
    <Code title="Terminal">{'crumb connectors detect --open'}</Code>
    <p>Crumb prints what it found and the recommended setup, then opens the <Link href="/connect#your-agents">connectors page</Link> with those agents at the top. Leave out <code>--open</code> to stay in the terminal, or add <code>--json</code> for machine-readable output.</p>
    <Callout type="note" title="Nothing leaves your machine">Detection checks whether each agent&apos;s executable is on your <code>PATH</code> and whether its config folder (such as <code>~/.claude</code>) exists. It never runs the agent or reads a file. <code>--open</code> puts only the agent names in the link, after <code>#</code>, for example <code>#detected=claude,codex</code>. Browsers never send that part of a link to the server, and the page reads it only in your browser.</Callout>

    <h2 id="what">What you can set up</h2>
    <OptionTable head={['Setup', 'What it does']} rows={[
      ['Crumb\'s memory', <>Adds Crumb&apos;s memory as an MCP server (<code key="c">crumb memory serve</code>), so the other agent reads and adds to the same project memory as Crumb. Coming in v2.5.</>],
      ['Run Crumb\'s turns through the agent', <>Claude Code, Codex and OpenCode can run the agent&apos;s work instead of Crumb&apos;s own harness, through <code key="c">harness</code> in <code key="f">.crumb/agent.json</code>. Crumb still owns permissions, the sandbox and approvals.</>],
      ['Use Crumb in your editor', <><code key="c">crumb acp</code> makes Crumb the agent in Zed and other Agent Client Protocol editors. See <Link key="l" href="/docs/editors">Editor integration</Link>.</>],
    ]} />
    <p>The exact snippets for every agent are on the <Link href="/connect#your-agents">connectors page</Link>. The terminal and the page use the same list.</p>

    <h2 id="supported">Supported agents</h2>
    <p>Claude Code, Codex CLI, Gemini CLI, OpenCode, Cursor CLI, Aider and Zed. Crumb detects Cursor CLI and Aider but has no confirmed setup for them yet.</p>
  </article>
}
