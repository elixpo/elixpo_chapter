import Link from 'next/link'
import { ChapterHero } from '@/app/components/ChapterHero'
import { SiteFooter } from '@/app/components/SiteFooter'
import { SiteHeader } from '@/app/components/SiteHeader'
import { NextChapter, PlainWords } from '@/app/components/Story'
import { pageMetadata } from '@/lib/seo'

export const metadata = pageMetadata({
  title: 'Features',
  description: 'Crumb keeps your real shell, adds an agent that asks before acting, sandboxes agent commands on Linux, and keeps working when AI is unavailable.',
  path: '/features',
  keywords: ['AI terminal', 'terminal agent', 'native shell AI', 'sandboxed agent', 'Rust terminal'],
})

const GROUPS = [
  {
    title: 'Your terminal',
    items: [
      { title: 'Your real shell', copy: 'Bash, Zsh or PowerShell run your commands, pipes, environment variables and full-screen programs exactly as before.' },
      { title: 'No AI for commands', copy: 'Crumb recognizes commands on your machine before anything else. That check is local, instant and free.' },
      { title: 'Full screen or inline', copy: 'Full screen by default, like other terminal agents. Set CRUMB_INLINE=1 to stay in your terminal\'s scrollback.' },
      { title: 'Still a terminal without AI', copy: 'If a model, the network or a plugin fails, the shell keeps working and nothing waits on a server to start.' },
    ],
  },
  {
    title: 'The agent',
    items: [
      { title: 'Plain-English requests', copy: 'Describe the outcome. The agent reads files, runs commands and checks the result in as many steps as it needs.' },
      { title: '@ for context', copy: 'Point at a file or folder with @ and the agent reads exactly that, instead of guessing what you meant.' },
      { title: 'Helper agents', copy: 'Bigger jobs can split across helpers that work in parallel. Watch them with /agents.' },
      { title: 'Sessions you can resume', copy: 'Pick a task up later with crumb --resume, or drive Crumb from scripts and CI with crumb exec --json.' },
    ],
  },
  {
    title: 'Safety',
    items: [
      { title: 'Approval before changes', copy: 'Edits, commands and network access go through the approval mode you choose. The model can never approve itself.' },
      { title: 'Linux sandbox', copy: 'Agent commands run under Landlock and can only write inside your project, temporary folders and toolchain caches.' },
      { title: 'Ctrl+C stops everything', copy: 'One shortcut stops the answer, its tools and the command running underneath.' },
      { title: 'Keys stay out of the shell', copy: 'Pollinations is connected in the browser. Your terminal gets a token in the OS keychain, never in history or config.' },
    ],
  },
  {
    title: 'Extend and integrate',
    items: [
      { title: 'Skills', copy: 'Install reusable ways of working, such as code review, from the marketplace. They stay off until you turn them on.' },
      { title: 'MCP plugins', copy: 'Give the agent tools through MCP servers, started with a cleared environment.' },
      { title: 'Editor agent', copy: 'crumb acp makes Crumb the coding agent in editors that speak the Agent Client Protocol, such as Zed.' },
      { title: 'Hooks and notifications', copy: 'Run your checks after edits, and get a desktop notification when a long task finishes.' },
    ],
  },
]

const ROUTING = [
  { input: 'cargo test --workspace', handler: 'Your shell', network: 'No' },
  { input: 'fix the failing test', handler: 'Crumb agent', network: 'Yes' },
  { input: '/skills', handler: 'Crumb', network: 'No' },
  { input: 'summarize @README.md', handler: 'Agent, with that file', network: 'Yes' },
]

export default function FeaturesPage() {
  return <><SiteHeader /><main className="story-page">
    <ChapterHero
      href="/features"
      eyebrow="Features"
      title="Everything Crumb does, on top of the terminal you already have."
      lead="Crumb never replaces your shell. It adds an agent that can read your project, take the steps a job needs and check its own work, and it shows you each risky action before it happens."
    >
      <div className="button-row">
        <Link className="button" href="/docs/getting-started">Get started</Link>
        <Link className="button button-secondary" href="/docs/security">How Crumb stays safe</Link>
      </div>
    </ChapterHero>

    <div className="container story-body">
      <PlainWords title="New to terminals?">
        <p>A <strong>terminal</strong> is the text window where you type instructions to your computer, like <code>ls</code> to list files. Crumb is a terminal that also understands plain English: type &ldquo;why is my site not loading?&rdquo; and its agent looks into it, while ordinary commands still work exactly as you type them.</p>
      </PlainWords>

      {GROUPS.map(group => <section className="story-section" key={group.title}>
        <h2 className="story-heading">{group.title}</h2>
        <div className="card-grid card-grid-4">
          {group.items.map(item => <article className="card" key={item.title}><h3>{item.title}</h3><p>{item.copy}</p></article>)}
        </div>
      </section>)}

      <section className="story-section split">
        <div>
          <h2 className="story-heading">Predictable routing</h2>
          <p className="muted">Each line is checked on your machine first. Commands go straight to your shell; only requests in plain English reach the agent.</p>
        </div>
        <div className="table-card" role="table" aria-label="What handles each kind of input">
          <div className="table-row table-head" role="row"><span role="columnheader">You type</span><span role="columnheader">Handled by</span><span role="columnheader">Network</span></div>
          {ROUTING.map(row => <div className="table-row" role="row" key={row.input}><code role="cell">{row.input}</code><span role="cell">{row.handler}</span><span role="cell">{row.network}</span></div>)}
        </div>
      </section>

      <NextChapter href="/features" />
    </div>
  </main><SiteFooter /></>
}
