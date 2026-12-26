import Link from 'next/link'
import type { ReactNode } from 'react'
import { BrandIcon, type BrandSlug, type GlyphName } from '@/app/components/BrandIcon'
import { ConnectionPair, PollinationsGlyph, PollinationsLockup } from '@/app/components/BrandMarks'
import { ChapterHero } from '@/app/components/ChapterHero'
import { CommandLine, CopyButton } from '@/app/components/CopyButton'
import { SiteFooter } from '@/app/components/SiteFooter'
import { SiteHeader } from '@/app/components/SiteHeader'
import { NextChapter } from '@/app/components/Story'
import { MODEL_POLICY } from '@/lib/model-policy'
import { pageMetadata } from '@/lib/seo'
import { DetectedAgents } from './DetectedAgents'
import { setupState } from '@/lib/setup-state'

const REPO = 'https://github.com/elixpo/crumb.elixpo'
const MANAGE_URL = 'https://enter.pollinations.ai/account#connectors'
const CHAT_CONNECTORS_URL = 'https://chat.elixpo.com/settings?section=connectors'

/** The coding_cli harness keys from docs/examples/agent-config-codex.json. */
const CODEX_CONFIG = `{
  "harness": {
    "kind": "coding_cli",
    "backend": "codex",
    "command": "codex",
    "capabilities": [
      {
        "provider": "openai",
        "model": "gpt-5.6-sol",
        "reasoning_efforts": ["none", "low", "medium", "high", "xhigh", "max"]
      }
    ]
  },
  "models": {
    "text": [
      { "provider": "openai", "model": "gpt-5.6-sol", "effort": "medium" }
    ]
  }
}`

const TOC = [
  { href: '#pollinations', label: 'Pollinations' },
  { href: '#other-agents', label: 'Other agents' },
  { href: '#your-agents', label: 'Your agents' },
  { href: '#services', label: 'Services' },
  { href: '#switch-on', label: 'Switch on' },
  { href: '#control', label: 'Your control' },
]

export const metadata = pageMetadata({
  title: 'Connectors',
  description: 'Connect Crumb to Pollinations, to coding agents such as Codex and Claude Code, and to Gmail, Google Calendar, Slack, Notion, GitHub and more, with every action approved by you.',
  path: '/connect',
  keywords: ['AI terminal connectors', 'Codex', 'Claude Code', 'Gmail AI agent', 'Slack AI agent', 'Notion AI agent', 'MCP connectors'],
})

type Icon = { brand: BrandSlug } | { glyph: GlyphName }

/** Results the Pollinations connect and disconnect routes send back here. */
const NOTICES: Record<string, { tone: 'success' | 'error'; text: string }> = {
  connected: { tone: 'success', text: 'Pollinations is connected. Run /auth login in Crumb to start using the agent.' },
  disconnected: { tone: 'success', text: 'Pollinations is disconnected. Terminals that signed in earlier keep their token until it expires; revoke it at Pollinations to stop it everywhere.' },
  denied: { tone: 'error', text: 'The Pollinations request was cancelled, so nothing was connected. You can try again.' },
  failed: { tone: 'error', text: 'Pollinations could not be connected. Please try again in a moment.' },
  invalid_session: { tone: 'error', text: 'Your sign-in changed while connecting. Sign in again and retry.' },
  disconnect_failed: { tone: 'error', text: 'Pollinations could not be disconnected. Refresh the page and try again.' },
}

function date(seconds: number) {
  return new Date(seconds * 1000).toLocaleDateString('en-US', { dateStyle: 'medium' })
}

function since(seconds: number) {
  const days = Math.floor((Date.now() / 1000 - seconds) / 86400)
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`
}

interface Agent {
  icon: Icon
  name: string
  role: string
  copy: string
  /** How to set it up: a command, a link, or nothing yet. */
  setup?: { commands?: string[]; config?: { file: string; text: string }; href: string; label: string; external?: boolean }
}

/** Agents other than Pollinations, in the order people ask for them. */
const AGENTS: Agent[] = [
  { icon: { glyph: 'terminal' }, name: 'Codex CLI', role: 'Runs Crumb\'s turns', copy: 'Send the agent\'s work through the Codex CLI instead of Crumb\'s own harness. Add this to the project\'s .crumb/agent.json, use a model your Codex account offers, then check it with /doctor. Crumb still owns permissions, the sandbox and approvals.', setup: { config: { file: '.crumb/agent.json', text: CODEX_CONFIG }, href: `${REPO}/blob/main/docs/development/coding-backends.md`, label: 'Backend guide', external: true } },
  { icon: { brand: 'claude' }, name: 'Claude Code', role: 'Uses Crumb · runs Crumb\'s turns', copy: 'Hand Crumb a whole task from Claude Code with the Crumb plugin, or run Crumb\'s turns through Claude Code.', setup: { commands: ['/plugin marketplace add elixpo/crumb.elixpo', '/plugin install crumb@elixpo'], href: `${REPO}/tree/main/integrations/claude-code`, label: 'Plugin guide', external: true } },
  { icon: { brand: 'zedindustries' }, name: 'Zed and ACP editors', role: 'Uses Crumb', copy: 'Use Crumb as the agent inside Zed and other editors that speak the Agent Client Protocol.', setup: { commands: ['crumb acp'], href: '/docs/editors', label: 'Editor guide' } },
  { icon: { brand: 'modelcontextprotocol' }, name: 'Any MCP client', role: 'Uses Crumb', copy: 'Run Crumb as an MCP server so any agent that speaks MCP can read your project or hand Crumb a task.', setup: { commands: ['crumb mcp serve'], href: '/docs/mcp#serve', label: 'MCP guide' } },
  { icon: { brand: 'opencode' }, name: 'OpenCode', role: 'Runs Crumb\'s turns', copy: 'Send the agent\'s work through OpenCode instead of Crumb\'s own harness. Crumb still owns permissions, the sandbox and approvals.', setup: { href: '#agent-opencode', label: 'Setup' } },
  { icon: { brand: 'googlegemini' }, name: 'Gemini CLI', role: 'Coming soon', copy: 'Working with the Gemini CLI is planned. Tell us how you would use it together with Crumb.' },
]

interface Service { icon: Icon; name: string; copy: string }

/** The most requested apps; many more are available when connecting. */
const SERVICES: Service[] = [
  { icon: { brand: 'gmail' }, name: 'Gmail', copy: 'Find and summarize mail, and draft replies for you to check.' },
  { icon: { brand: 'googlecalendar' }, name: 'Google Calendar', copy: 'Look up your schedule and suggest or create events.' },
  { icon: { glyph: 'chat' }, name: 'Slack', copy: 'Read channels you belong to and post messages you approve.' },
  { icon: { brand: 'notion' }, name: 'Notion', copy: 'Search pages and databases, and add notes to them.' },
  { icon: { brand: 'github' }, name: 'GitHub', copy: 'Work with your issues and pull requests, and commit to a branch.' },
  { icon: { brand: 'googledrive' }, name: 'Google Drive', copy: 'Find files and read documents you point it to.' },
  { icon: { brand: 'googlesheets' }, name: 'Google Sheets', copy: 'Read a sheet, or add and update rows.' },
]

const FACTS = [
  { title: 'Crumb never holds your app logins', copy: 'You sign in to each app on the connector sign-in page. The connection is held by our connector partners, Pollinations and Composio; Crumb never sees or stores those passwords or tokens.' },
  { title: 'Every action asks first', copy: 'Crumb shows each connector action and waits for your yes, unless you grant that tool with /plugins allow or switch to full access. This needs Crumb 1.7.2 or later.' },
  { title: 'Off by default, easy to remove', copy: 'Nothing connects until you switch it on. /connectors off removes the agent\'s access in that project; disconnect an app on the connector page to cut it off everywhere.' },
]

function iconFor(icon: Icon) {
  return 'brand' in icon ? <BrandIcon brand={icon.brand} /> : <BrandIcon glyph={icon.glyph} />
}

function Row({ icon, name, tag, copy, action, children }: { icon: Icon; name: string; tag?: ReactNode; copy: string; action: ReactNode; children?: ReactNode }) {
  return <li className="connector-row">
    {iconFor(icon)}
    <div className="connector-row-body">
      <h3>{name}{tag}</h3>
      <p>{copy}</p>
      {children}
    </div>
    <div className="connector-row-action">{action}</div>
  </li>
}

function external(href: string, label: string, className = 'button button-secondary button-small') {
  return <a className={className} href={href} target="_blank" rel="noreferrer">{label} ↗</a>
}

function ConfigBlock({ file, text }: { file: string; text: string }) {
  return <div className="config-block">
    <div className="config-block-head"><code>{file}</code><CopyButton text={text} /></div>
    <pre><code>{text}</code></pre>
  </div>
}

export default async function ConnectPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams
  const { user, pollinations, terminalLastSeen } = await setupState()
  const connectHref = user ? '/api/integrations/pollinations/connect' : '/login?return_to=%2Fconnect'
  const notice = NOTICES[typeof params.pollinations === 'string' ? params.pollinations : '']
  const reference = typeof params.error_ref === 'string' ? params.error_ref.replace(/[^a-z0-9-]/gi, '').slice(0, 16) : ''
  const steps = [
    { done: Boolean(user), title: 'Sign in to Crumb', body: user ? <>Signed in as <strong>{user.displayName}</strong>.</> : <>Use your Elixpo account. This only signs you in to the website.</> },
    { done: Boolean(pollinations), title: 'Connect Pollinations', body: pollinations ? <>Access until {date(pollinations.expiresAt)}.</> : <>Approve access at Pollinations, then come back here.</> },
    { done: Boolean(pollinations && terminalLastSeen), title: <>Run <code>/auth login</code> in Crumb</>, body: terminalLastSeen ? <>Your terminal last signed in {since(terminalLastSeen)}.</> : <>No terminal has signed in to this account yet.</> },
  ]
  const current = steps.findIndex(step => !step.done)

  return <><SiteHeader /><main className="story-page">
    <ChapterHero
      href="/connect"
      eyebrow="Connectors"
      title={<>Connect Crumb to the agents and apps you already use.</>}
      lead="Pollinations supplies the models behind Crumb's own agent, and coding agents such as Codex and Claude Code can work with Crumb. Crumb's connectors let the agent reach Gmail, Slack, Notion, GitHub and more. Every action still asks you first."
    >
      <div className="button-row">
        <a className="button" href="#agents">Agents</a>
        <a className="button button-secondary" href="#services">Services</a>
      </div>
    </ChapterHero>

    <div className="scroll-cue-wrap">
      <a className="scroll-cue" href="#agents" aria-label="Scroll to the connectors">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
      </a>
    </div>

    <div className="container story-body connectors-body">
      <nav className="connectors-toc" aria-label="On this page">
        <span>On this page</span>
        {TOC.map(item => <a key={item.href} href={item.href}>{item.label}</a>)}
      </nav>

      {notice && <div className={`notice notice-${notice.tone}`} role="status">{notice.text}{reference && <> Reference: <code>{reference}</code></>}</div>}

      <section className="story-section connector-section" id="agents">
        <p className="eyebrow">Agents</p>
        <h2 className="story-heading">The agent that does the work</h2>
        <p className="story-intro">Pollinations supplies the models behind Crumb&apos;s own agent. It is the primary choice, and the one most people need.</p>

        <article id="pollinations" className={`pollinations-feature connector-section${pollinations ? ' is-connected' : ''}`}>
          <div className="pollinations-feature-top">
            <div className="pollinations-feature-head">
              <ConnectionPair connected={Boolean(pollinations)} size={48} />
              <div>
                <p className="pollinations-feature-tags"><span className="primary-chip">Primary</span><span className={`status-chip ${pollinations ? 'ok' : ''}`}>{pollinations ? `Connected · until ${date(pollinations.expiresAt)}` : 'Not connected'}</span></p>
                <h3><PollinationsLockup height={24} /></h3>
              </div>
            </div>
            <div className="button-row">
              {pollinations
                ? <><a className="button button-secondary" href="/api/integrations/pollinations/connect">Reconnect</a><form method="post" action="/api/integrations/pollinations/disconnect"><button className="button button-danger" type="submit">Disconnect</button></form></>
                : <a className="button button-pollinations" href={connectHref}><PollinationsGlyph size={18} inverse />{user ? 'Connect Pollinations' : 'Sign in to connect'}</a>}
            </div>
          </div>
          <p className="pollinations-feature-copy">The models behind Crumb&apos;s own agent: text, web search, images and speech. Connect once in your browser, then run <code>/auth login</code> in Crumb; no keys to copy, and your key never goes into your shell, history or config files.</p>
          <ol className="pollinations-steps">
            {steps.map((step, index) => <li key={index} className={step.done ? 'done' : index === current ? 'current' : ''}>
              <span className="pollinations-step-marker">{step.done ? '✓' : index + 1}</span>
              <div><strong>{step.title}</strong><span>{step.body}</span></div>
            </li>)}
          </ol>
          <details className="pollinations-more">
            <summary>What Crumb can access, and where the token lives</summary>
            <div className="pollinations-more-grid">
              <div><h4>Access</h4><p>Your Pollinations profile and usage (<code>{pollinations?.scope || 'profile usage'}</code>), and only the models below, for 30 days. Reconnect to renew.</p></div>
              <div><h4>Where the token lives</h4><p>On the website, encrypted and tied to your account. In your terminal, in your system keychain. Never in prompts, logs or project files.</p></div>
              <div><h4>Models</h4><p>Text: {MODEL_POLICY.text.join(', ')}. Search: {MODEL_POLICY.webSearch.join(', ')}. Images: {MODEL_POLICY.image.join(', ')}. Speech: {[...MODEL_POLICY.transcription, ...MODEL_POLICY.audio].join(', ')}.</p></div>
            </div>
            <p className="muted">To cut off access everywhere, disconnect here and revoke Crumb in your <a href="https://enter.pollinations.ai" target="_blank" rel="noreferrer">Pollinations account ↗</a>. Browser sign-ins are under <Link href="/profile/sessions">website sessions</Link>.</p>
          </details>
        </article>

        <div className="or-divider" id="other-agents" role="separator"><span>or</span></div>
        <p className="story-intro or-intro">Work with another coding agent. These are optional: they run Crumb&apos;s turns or use Crumb as a tool, and Crumb keeps the permissions.</p>

        <ul className="connector-list">
          {AGENTS.map(agent => <Row
            key={agent.name}
            icon={agent.icon}
            name={agent.name}
            tag={<span className={`connector-tag${agent.setup ? '' : ' soon'}`}>{agent.role}</span>}
            copy={agent.copy}
            action={agent.setup
              ? (agent.setup.external ? external(agent.setup.href, agent.setup.label) : <Link className="button button-secondary button-small" href={agent.setup.href}>{agent.setup.label}</Link>)
              : external(`${REPO}/issues/new?template=plugin.yml`, 'Ask for it')}
          ><>{agent.setup?.commands?.map(command => <CommandLine key={command} command={command} prompt={command.startsWith('/') ? '›' : '$'} />)}{agent.setup?.config && <ConfigBlock file={agent.setup.config.file} text={agent.setup.config.text} />}</></Row>)}
        </ul>
      </section>

      <section className="story-section connector-section" id="your-agents">
        <p className="eyebrow">Your agents</p>
        <h2 className="story-heading">Use Crumb with the agents you already have</h2>
        <p className="story-intro">Ready-to-paste setup for the coding agents people already use: give them Crumb&apos;s memory, run Crumb&apos;s turns through them, or use Crumb inside your editor. <Link href="/docs/other-agents">How it works</Link>.</p>
        <DetectedAgents />
      </section>

      <section className="story-section connector-section" id="services">
        <p className="eyebrow">Services</p>
        <h2 className="story-heading">Apps the agent can work in</h2>
        <p className="story-intro">Crumb&apos;s connectors let the agent work in your apps. Connect opens the connector sign-in page, where you pick the app and sign in to it. That is also where you see what is connected, and disconnect an app.</p>
        {!pollinations && <div className="connector-notice" role="status">Connectors use your Crumb connection, so <a href="#pollinations">connect above</a> first.</div>}

        <ul className="connector-list">
          {SERVICES.map(service => <Row key={service.name} icon={service.icon} name={service.name} copy={service.copy} action={external(MANAGE_URL, 'Connect', 'button button-small')} />)}
          <li className="connector-row connector-row-more">
            <span className="brand-icon brand-icon-glyph" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg></span>
            <div className="connector-row-body"><h3>Many more apps</h3><p>Hundreds more apps are available. Search for the one you need when you connect.</p></div>
            <div className="connector-row-action">{external(MANAGE_URL, 'Browse apps')}</div>
          </li>
          <Row icon={{ glyph: 'chat' }} name="Connectors on the web" copy="Manage the tools chat.elixpo can use in its connector settings." action={external(CHAT_CONNECTORS_URL, 'Open chat.elixpo')} />
        </ul>

        <div className="connector-switch connector-section" id="switch-on">
          <div>
            <h3>Then switch connectors on in Crumb</h3>
            <p className="muted">Use Crumb 1.7.2 or later (<code>crumb --version</code>). In the project folder, run the command, then ask in plain words, such as &ldquo;what&apos;s on my calendar tomorrow?&rdquo;. If an app isn&apos;t connected yet, the agent gives you a sign-in link that works for 10 minutes.</p>
          </div>
          <CommandLine command="/connectors on" prompt="›" />
        </div>
      </section>

      <section className="story-section connector-section" id="control">
        <h2 className="story-heading">What stays in your control</h2>
        <div className="card-grid card-grid-3 rule-cards">
          {FACTS.map((fact, index) => <article className="card" key={fact.title}><span className="step-number">{index + 1}</span><h3>{fact.title}</h3><p>{fact.copy}</p></article>)}
        </div>
      </section>

      <p className="page-foot">Looking for tools that run on your machine, such as a database tool? Those are <Link href="/plugins">plugins</Link>.</p>
      <p className="page-foot">This page can&apos;t show which apps you have connected yet; the connector page does. How the connectors server is added is in the <Link href="/docs/mcp">MCP guide</Link>. Brand icons from <a href="https://simpleicons.org" target="_blank" rel="noreferrer">Simple Icons</a>; trademarks belong to their owners.</p>
      <NextChapter href="/connect" />
    </div>
  </main><SiteFooter /></>
}
