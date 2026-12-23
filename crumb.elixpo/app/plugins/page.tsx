import Link from 'next/link'
import type { ReactNode } from 'react'
import { BrandIcon, type BrandSlug, type GlyphName } from '@/app/components/BrandIcon'
import { ChapterHero } from '@/app/components/ChapterHero'
import { CommandLine } from '@/app/components/CopyButton'
import { SiteFooter } from '@/app/components/SiteFooter'
import { SiteHeader } from '@/app/components/SiteHeader'
import { Illustration, NextChapter } from '@/app/components/Story'
import { marketplacePackages } from '@/lib/marketplace'
import { pageMetadata } from '@/lib/seo'

const REPO = 'https://github.com/elixpo/crumb.elixpo'

export const metadata = pageMetadata({
  title: 'Plugins',
  description: 'Plugins give Crumb\'s agent tools that run on your machine, only through doors you open and with your approval.',
  path: '/plugins',
  keywords: ['AI terminal plugins', 'MCP terminal', 'developer tools', 'terminal integrations'],
})

type Icon = { brand: BrandSlug } | { glyph: GlyphName }

const TOC = [
  { href: '#built-in', label: 'Built in' },
  { href: '#marketplace', label: 'Marketplace' },
  { href: '#plugins-or-connect', label: 'Plugins or Connect?' },
  { href: '#control', label: 'Your control' },
]

const BUILT_IN: Array<{ icon: Icon; name: string; copy: string }> = [
  { icon: { glyph: 'folder' }, name: 'Your project files', copy: 'Read, search and edit files inside the folder you opened Crumb in. Nothing outside it.' },
  { icon: { brand: 'github' }, name: 'GitHub reading', copy: 'Look up public repositories, issues and pull requests. No GitHub account or token needed.' },
  { icon: { brand: 'modelcontextprotocol' }, name: 'Any MCP server', copy: 'Add tools that speak MCP, a common standard for AI tools. Crumb starts each one with nothing but what you allow.' },
]

const RULES = [
  { title: 'It says what it will do', copy: 'Before a tool changes anything, Crumb shows you the action and waits for your yes.' },
  { title: 'You can stop it any time', copy: 'Press Ctrl+C and the agent, the tool and anything running underneath stop together.' },
  { title: 'Removing it is clean', copy: 'Uninstall a tool and Crumb keeps working exactly as before, as a normal terminal.' },
]

const mcps = marketplacePackages.filter(entry => entry.mcp_servers?.length)

function Row({ icon, name, tag, copy, action, children }: { icon: Icon; name: string; tag?: ReactNode; copy: string; action?: ReactNode; children?: ReactNode }) {
  return <li className="connector-row">
    {'brand' in icon ? <BrandIcon brand={icon.brand} /> : <BrandIcon glyph={icon.glyph} />}
    <div className="connector-row-body">
      <h3>{name}{tag}</h3>
      <p>{copy}</p>
      {children}
    </div>
    {action && <div className="connector-row-action">{action}</div>}
  </li>
}

export default function PluginsPage() {
  return <><SiteHeader /><main className="story-page">
    <ChapterHero
      href="/plugins"
      eyebrow="Plugins"
      title={<>Give Crumb tools, and decide which doors it can open.</>}
      lead="Out of the box, the agent can read and edit the files in your project. Plugins add more tools that run on your machine: reading GitHub, talking to a database, running a check. Every tool asks before it changes anything."
    >
      <div className="button-row">
        <a className="button" href="#marketplace">See available tools</a>
        <a className="button button-secondary" href={`${REPO}/issues/new?template=plugin.yml`} target="_blank" rel="noreferrer">Ask for a new tool</a>
      </div>
    </ChapterHero>

    <div className="scroll-cue-wrap">
      <a className="scroll-cue" href="#built-in" aria-label="Scroll to the tools">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
      </a>
    </div>

    <div className="container story-body connectors-body">
      <nav className="connectors-toc" aria-label="On this page">
        <span>On this page</span>
        {TOC.map(item => <a key={item.href} href={item.href}>{item.label}</a>)}
      </nav>

      <section className="story-section connector-section" id="built-in">
        <p className="eyebrow">Built in</p>
        <h2 className="story-heading">Tools that come with Crumb</h2>
        <p className="story-intro">Nothing to install. These work as soon as Crumb is set up.</p>
        <ul className="connector-list">
          {BUILT_IN.map(tool => <Row key={tool.name} icon={tool.icon} name={tool.name} tag={<span className="connector-tag">Included</span>} copy={tool.copy} />)}
        </ul>
      </section>

      {mcps.length > 0 && <section className="story-section connector-section" id="marketplace">
        <p className="eyebrow">Marketplace</p>
        <h2 className="story-heading">Add more tools</h2>
        <p className="story-intro">Inside Crumb, run the command shown for a tool. Crumb checks the files before installing, and nothing turns on by itself.</p>
        <ul className="connector-list">
          {mcps.map(plugin => <Row
            key={plugin.id}
            icon={{ glyph: 'package' }}
            name={plugin.display_name}
            tag={<span className="connector-tag">v{plugin.version}</span>}
            copy={plugin.description}
          ><CommandLine command={`/marketplace install ${plugin.id}`} prompt="›" /></Row>)}
          <li className="connector-row connector-row-more">
            <span className="brand-icon brand-icon-glyph" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg></span>
            <div className="connector-row-body"><h3>Your own MCP server</h3><p>Add any MCP server to the project, switch it on, and choose which of its tools the agent may use.</p></div>
            <div className="connector-row-action"><Link className="button button-secondary button-small" href="/docs/mcp">MCP guide</Link></div>
          </li>
        </ul>
      </section>}

      <section className="story-section connector-section" id="plugins-or-connect">
        <h2 className="story-heading">Plugins or Connect?</h2>
        <p className="story-intro">Both give the agent more to work with. The difference is where the tool runs.</p>
        <div className="scope-compare">
          <article className="scope-card is-here">
            <span className="scope-label">This page</span>
            <h3>Plugins</h3>
            <p>Tools that run on your machine, next to your project.</p>
            <ul>
              <li>Your project files and GitHub reading</li>
              <li>Local MCP servers, such as a database tool</li>
              <li>Managed with <code>/plugins</code></li>
            </ul>
          </article>
          <article className="scope-card">
            <span className="scope-label">Connect</span>
            <h3>Models, agents and apps</h3>
            <p>Things that live online, which Crumb connects to.</p>
            <ul>
              <li>Pollinations, the models behind the agent</li>
              <li>Other coding agents, such as Codex and Claude Code</li>
              <li>Your apps, such as Gmail, Slack and Notion, with <code>/connectors</code></li>
            </ul>
            <Link className="button button-secondary button-small" href="/connect">Go to Connect →</Link>
          </article>
        </div>
        <ol className="flow-diagram">
          <li><Illustration kind="recipe" /><strong>Skill</strong><span>Says how to do the job: &ldquo;review this change carefully&rdquo;.</span></li>
          <li><Illustration kind="tools" /><strong>Plugin</strong><span>Does a step of it: reads the change, runs the checks.</span></li>
          <li><Illustration kind="plug" /><strong>Model</strong><span>Thinks it through and writes the answer.</span></li>
        </ol>
      </section>

      <section className="story-section connector-section" id="control">
        <h2 className="story-heading">What stays in your control</h2>
        <div className="card-grid card-grid-3 rule-cards">
          {RULES.map((rule, index) => <article className="card" key={rule.title}><span className="step-number">{index + 1}</span><h3>{rule.title}</h3><p>{rule.copy}</p></article>)}
        </div>
      </section>

      <section className="story-section help-band">
        <div>
          <h2>Wish Crumb could use a tool it can&apos;t yet?</h2>
          <p>Tell us what you&apos;d like it to do, in your own words. You don&apos;t need to know how to build it; describing the job is the most useful part.</p>
        </div>
        <div className="button-row">
          <a className="button" href={`${REPO}/issues/new?template=plugin.yml`} target="_blank" rel="noreferrer">Describe a tool</a>
          <Link className="button button-secondary" href="/contribute">Other ways to help</Link>
        </div>
      </section>

      <NextChapter href="/plugins" />
    </div>
  </main><SiteFooter /></>
}
