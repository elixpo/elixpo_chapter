import Link from 'next/link'
import { headers } from 'next/headers'
import { FIRST_COMMANDS, platformFromUserAgent } from '@/lib/platform'
import { LATEST_VERSION } from '@/lib/release'
import { setupState } from '@/lib/setup-state'
import { CHAPTERS } from '@/lib/story'
import { CommandLine } from './components/CopyButton'
import { SetupCard } from './components/SetupCard'
import { ShaderBackdrop } from './components/ShaderBackdrop'
import { ILLUSTRATION_FOR, Illustration } from './components/Story'
import { SiteFooter } from './components/SiteFooter'
import { SiteHeader } from './components/SiteHeader'

const REPO = 'https://github.com/elixpo/crumb.elixpo'

const ICONS = {
  terminal: <><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="m7.5 9.5 3 2.5-3 2.5M13 15h4" /></>,
  approve: <><path d="M12 3 5 6v5c0 4.5 3 7.9 7 10 4-2.1 7-5.5 7-10V6l-7-3Z" /><path d="m9 12 2 2 4-4" /></>,
  sandbox: <><rect x="4" y="10" width="16" height="10" rx="2.5" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></>,
  offline: <><path d="M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0" /><circle cx="12" cy="19.5" r="1" /><path d="M3 4l18 16" /></>,
}

const HIGHLIGHTS: Array<{ icon: keyof typeof ICONS; title: string; copy: string }> = [
  { icon: 'terminal', title: 'Your shell stays yours', copy: 'Commands run in Bash, Zsh or PowerShell exactly as before. Crumb only steps in when you write in plain English.' },
  { icon: 'approve', title: 'It asks before acting', copy: 'Edits, commands and network access go through approvals you set. The model can never approve itself.' },
  { icon: 'sandbox', title: 'Sandboxed on Linux', copy: 'Agent commands run in a Landlock sandbox that can only write to your project, so ~/.ssh and your dotfiles stay untouched.' },
  { icon: 'offline', title: 'Works without AI', copy: 'If the network, a model or a plugin is down, Crumb is still a normal terminal. Nothing waits on a server to start.' },
]

const ROUTING = [
  { input: 'cargo test --workspace', handler: 'Your shell', network: 'No' },
  { input: 'why are the tests failing?', handler: 'Crumb agent', network: 'Yes' },
  { input: '/marketplace', handler: 'Crumb', network: 'Only to sync' },
  { input: 'summarize @README.md', handler: 'Agent, with that file', network: 'Yes' },
]

export default async function Home() {
  const [state, requestHeaders] = await Promise.all([setupState(), headers()])
  const platform = platformFromUserAgent(requestHeaders.get('user-agent'))

  return <><SiteHeader /><main>
    <section className="hero">
      <div className="hero-backdrop" aria-hidden="true"><ShaderBackdrop /><span className="hero-grid-lines" /><span className="glow glow-red" /><span className="glow glow-violet" /></div>
      <div className="container hero-center">
        <a className="announce" href={`${REPO}/releases/latest`} target="_blank" rel="noreferrer"><span>New</span>Crumb {LATEST_VERSION} is out · see what changed →</a>
        <h1>The terminal that <em>speaks your language</em>.</h1>
        <p className="lead">Type commands as you always do, or just say what you need in plain English. Crumb&apos;s agent reads your project, does the work and checks it, and it asks before anything risky.</p>
        <div className="button-row">
          <Link className="button button-large" href="/docs/getting-started">Get started</Link>
          <a className="button button-large button-secondary" href={REPO} target="_blank" rel="noreferrer">View on GitHub</a>
        </div>
        <ul className="hero-proof">
          <li>Linux, macOS and Windows</li>
          <li>In Debian and Ubuntu</li>
          <li>Homebrew and Scoop</li>
          <li>MIT licensed</li>
        </ul>
        <div className="hero-setup"><SetupCard state={state} platform={platform} /></div>
      </div>
      <div className="container">
        <figure className="demo-frame">
          <div className="demo-glow" aria-hidden="true" />
          <video src="/media/crumb-demo.mp4" poster="/media/crumb-demo-poster.jpg" autoPlay muted loop playsInline preload="metadata" aria-label="A recorded Crumb session: git log runs as usual, then Crumb answers questions about the project from README.md and AGENTS.md" />
          <figcaption>A real session, recorded with Crumb: normal commands and plain-English questions in the same terminal.</figcaption>
        </figure>
      </div>
    </section>

    <section className="section">
      <div className="container">
        <div className="section-head section-head-center">
          <p className="eyebrow">Why Crumb</p>
          <h2>An agent in your terminal, without giving up control.</h2>
        </div>
        <div className="card-grid card-grid-4">
          {HIGHLIGHTS.map(item => <article className="card card-feature" key={item.title}><span className="card-icon" aria-hidden="true"><svg viewBox="0 0 24 24">{ICONS[item.icon]}</svg></span><h3>{item.title}</h3><p>{item.copy}</p></article>)}
        </div>
        <p className="section-link section-link-center"><Link href="/features">See all features →</Link></p>
      </div>
    </section>

    <section className="section section-muted" id="first-commands">
      <div className="container split">
        <div className="section-head">
          <p className="eyebrow">First five minutes</p>
          <h2>Four things to type after installing.</h2>
          <p>Start Crumb in a project folder and try these in order. Lines that start with <code>/</code> are Crumb commands; everything else is either a shell command or a request for the agent.</p>
          <p className="section-link"><Link href="/docs/getting-started">Read the quickstart →</Link></p>
        </div>
        <ol className="command-steps">
          {FIRST_COMMANDS.map((item, index) => <li key={item.command}>
            <span className="step-number">{index + 1}</span>
            <div><CommandLine command={item.command} prompt={index === 0 ? '$' : '›'} /><p>{item.what}</p></div>
          </li>)}
        </ol>
      </div>
    </section>

    <section className="section">
      <div className="container split">
        <div className="section-head">
          <p className="eyebrow">Predictable by design</p>
          <h2>Commands stay commands. Questions go to the agent.</h2>
          <p>Crumb checks each line on your machine before anything else. Known commands go straight to your shell, so they never reach a model or the network.</p>
        </div>
        <div className="table-card" role="table" aria-label="What handles each kind of input">
          <div className="table-row table-head" role="row"><span role="columnheader">You type</span><span role="columnheader">Handled by</span><span role="columnheader">Network</span></div>
          {ROUTING.map(row => <div className="table-row" role="row" key={row.input}><code role="cell">{row.input}</code><span role="cell">{row.handler}</span><span role="cell">{row.network}</span></div>)}
        </div>
      </div>
    </section>

    <section className="section section-muted" id="story">
      <div className="container">
        <div className="section-head section-head-center">
          <p className="eyebrow">The story in six chapters</p>
          <h2>From &ldquo;what is this?&rdquo; to &ldquo;how can I help?&rdquo;</h2>
          <p>Each page of this site is one chapter. Read them in order, or jump to the one you need.</p>
        </div>
        <ol className="story-map">
          {CHAPTERS.map(chapter => <li key={chapter.href}>
            <Link className="story-map-card" href={chapter.href}>
              <Illustration kind={ILLUSTRATION_FOR[chapter.href]} />
              <small>Chapter {chapter.number}</small>
              <strong>{chapter.title}</strong>
              <span>{chapter.hook}</span>
              <em>{chapter.metaphor}</em>
            </Link>
          </li>)}
        </ol>
      </div>
    </section>

    <section className="section">
      <div className="container">
        <div className="cta-band">
          <div>
            <h2>Try it in your next terminal session.</h2>
            <p>Install takes a minute, and your shell keeps working the whole time.</p>
          </div>
          <div className="button-row">
            <Link className="button button-inverse" href="/docs/getting-started">Get started</Link>
            <a className="button button-ghost" href={REPO} target="_blank" rel="noreferrer">Star on GitHub</a>
          </div>
        </div>
      </div>
    </section>
  </main><SiteFooter /></>
}
