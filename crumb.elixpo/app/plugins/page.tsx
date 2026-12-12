import Link from 'next/link'
import { ChapterHero } from '@/app/components/ChapterHero'
import { CommandLine } from '@/app/components/CopyButton'
import { SiteFooter } from '@/app/components/SiteFooter'
import { SiteHeader } from '@/app/components/SiteHeader'
import { Illustration, NextChapter, PlainWords } from '@/app/components/Story'
import { marketplacePackages } from '@/lib/marketplace'
import { pageMetadata } from '@/lib/seo'

const REPO = 'https://github.com/elixpo/crumb.elixpo'

export const metadata = pageMetadata({
  title: 'Plugins',
  description: 'Plugins give Crumb\'s agent tools to reach other programs and services, only through doors you open and with your approval.',
  path: '/plugins',
  keywords: ['AI terminal plugins', 'MCP terminal', 'developer tools', 'terminal integrations'],
})

const BUILT_IN = [
  { mark: 'FS', name: 'Your project files', copy: 'Read, search and edit files inside the folder you opened Crumb in. Nothing outside it.', status: 'Included' },
  { mark: 'GH', name: 'GitHub reading', copy: 'Look up public repositories, issues and pull requests. No GitHub account or token needed.', status: 'Included' },
  { mark: 'MCP', name: 'Any MCP server', copy: 'Connect tools that speak MCP, a common standard for AI tools. Crumb starts each one with nothing but what you allow.', status: 'Included' },
]

const RULES = [
  { title: 'It says what it will do', copy: 'Before a tool changes anything, Crumb shows you the action and waits for your yes.' },
  { title: 'You can stop it any time', copy: 'Press Ctrl+C and the agent, the tool and anything running underneath stop together.' },
  { title: 'Removing it is clean', copy: 'Uninstall a tool and Crumb keeps working exactly as before, as a normal terminal.' },
]

const mcps = marketplacePackages.filter(entry => entry.mcp_servers?.length)

export default function PluginsPage() {
  return <><SiteHeader /><main className="story-page">
    <ChapterHero
      href="/plugins"
      eyebrow="Plugins"
      title={<>Give Crumb tools, and decide which doors it can open.</>}
      lead="Out of the box, the agent can read and edit the files in your project. Plugins add more tools: reading GitHub, talking to a database, using a service you rely on. Every tool asks before it changes anything."
    >
      <div className="button-row">
        <a className="button" href="#marketplace">See available tools</a>
        <a className="button button-secondary" href={`${REPO}/issues/new?template=plugin.yml`} target="_blank" rel="noreferrer">Ask for a new tool</a>
      </div>
    </ChapterHero>

    <div className="container story-body">
      <PlainWords>
        <p>If skills are <strong>recipes</strong> (the last chapter), plugins are the <strong>tools on the kitchen counter</strong>. A recipe can say &ldquo;use the mixer&rdquo;, but only if a mixer is there. You choose which tools are on the counter, and the agent asks before using one that changes something.</p>
      </PlainWords>

      <section className="story-section">
        <h2 className="story-heading">How the pieces fit together</h2>
        <ol className="flow-diagram">
          <li><Illustration kind="recipe" /><strong>Skill</strong><span>Says how to do the job: &ldquo;review this change carefully&rdquo;.</span></li>
          <li><Illustration kind="tools" /><strong>Plugin</strong><span>Does a step of it: reads the change, runs the checks.</span></li>
          <li><Illustration kind="plug" /><strong>Pollinations</strong><span>The AI model that thinks it through and writes the answer.</span></li>
        </ol>
      </section>

      <section className="story-section">
        <h2 className="story-heading">Tools that come with Crumb</h2>
        <p className="story-intro">Nothing to install. These work as soon as Crumb is set up.</p>
        <div className="card-grid card-grid-3">
          {BUILT_IN.map(plugin => <article className="card" key={plugin.name}>
            <div className="package-head"><span className="mark-badge">{plugin.mark}</span><div><h3>{plugin.name}</h3></div><span className="status-chip ok">{plugin.status}</span></div>
            <p>{plugin.copy}</p>
          </article>)}
        </div>
      </section>

      {mcps.length > 0 && <section className="story-section" id="marketplace">
        <h2 className="story-heading">Add more from the marketplace</h2>
        <p className="story-intro">Inside Crumb, type the command shown on a card. Crumb checks the files before installing, and nothing turns on by itself.</p>
        <div className="card-grid card-grid-2">
          {mcps.map(plugin => <article className="card package-card" key={plugin.id}>
            <div className="package-head"><span className="mark-badge">MCP</span><div><h3>{plugin.display_name}</h3><code>{plugin.id}</code></div><span className="version-chip">v{plugin.version}</span></div>
            <p>{plugin.description}</p>
            <CommandLine command={`/marketplace install ${plugin.id}`} prompt="›" />
          </article>)}
        </div>
      </section>}

      <section className="story-section">
        <h2 className="story-heading">Three rules every tool follows</h2>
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
