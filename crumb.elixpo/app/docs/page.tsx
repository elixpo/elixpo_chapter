import Link from 'next/link'
import { Illustration, PlainWords } from '@/app/components/Story'
import { DOCS_GROUPS } from '@/lib/docs-nav'
import { pageMetadata } from '@/lib/seo'
import { Code } from './DocsKit'

export const metadata = pageMetadata({ title: 'Documentation', description: 'Install Crumb, use commands and plain-English requests, set approvals, add skills and MCP servers, automate with crumb exec, and look up every command and setting.', path: '/docs', keywords: ['Crumb documentation', 'AI terminal guide', 'crumb exec', 'Crumb CLI reference'] })

const START = [
  { href: '/docs/getting-started', art: 'terminal' as const, title: 'Quickstart', copy: 'Install Crumb and run your first request in five minutes.' },
  { href: '/docs/cli', art: 'checklist' as const, title: 'Commands and questions', copy: 'How Crumb tells a command from a request.' },
  { href: '/docs/permissions', art: 'shield' as const, title: 'Approvals', copy: 'Decide what the agent may do without asking.' },
]

export default function DocsOverview() {
  return <article>
    <p className="docs-eyebrow">Documentation</p>
    <h1>Crumb documentation</h1>
    <p className="docs-lede">Crumb is a terminal with an AI agent built in. Commands run in your usual shell; plain-English requests go to the agent, which reads your project, takes the steps and checks the result, asking before anything risky.</p>
    <PlainWords>
      <p>New here? Start with the <Link href="/docs/getting-started">Quickstart</Link>. You can be asking Crumb questions in five minutes, and everything else on this page is there for when you want to go further.</p>
    </PlainWords>

    <h2 id="start-here">Start here</h2>
    <div className="docs-start">
      {START.map(item => <Link className="docs-start-card" href={item.href} key={item.href}><Illustration kind={item.art} /><strong>{item.title}</strong><span>{item.copy}</span></Link>)}
    </div>

    <h2 id="install">Install in one line</h2>
    <Code title="macOS and Linux">{"curl --proto '=https' --tlsv1.2 -LsSf https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.sh | sh"}</Code>
    <Code title="Windows PowerShell">{'irm https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.ps1 | iex'}</Code>
    <p>Homebrew, Scoop and apt are covered in <Link href="/docs/installation">Installation</Link>.</p>

    <h2 id="all-guides">All guides</h2>
    <div className="docs-groups">
      {DOCS_GROUPS.filter(group => group.title !== 'Getting started').map(group => <section key={group.title} className="docs-group">
        <h3>{group.title}</h3>
        <ul>{group.pages.map(page => <li key={page.href}><Link href={page.href}><strong>{page.title}</strong><span>{page.description}</span></Link></li>)}</ul>
      </section>)}
    </div>
  </article>
}
