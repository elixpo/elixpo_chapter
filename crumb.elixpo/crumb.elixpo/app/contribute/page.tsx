import Link from 'next/link'
import { ChapterHero } from '@/app/components/ChapterHero'
import { CommandLine } from '@/app/components/CopyButton'
import { SiteFooter } from '@/app/components/SiteFooter'
import { SiteHeader } from '@/app/components/SiteHeader'
import { Illustration, PlainWords } from '@/app/components/Story'
import { pageMetadata } from '@/lib/seo'

const REPO = 'https://github.com/elixpo/crumb.elixpo'

export const metadata = pageMetadata({
  title: 'Contribute',
  description: 'Help make Crumb better: describe a workflow, report a problem, improve a page, or pick up a first issue. Most help needs no code.',
  path: '/contribute',
  keywords: ['contribute to Crumb', 'open source contribution', 'good first issue', 'Rust open source'],
})

const NO_CODE = [
  { kind: 'recipe' as const, title: 'Describe a workflow', copy: 'Tell us a job you repeat and how you like it done. Good descriptions become skills.', action: 'Describe a workflow', href: `${REPO}/issues/new?template=skill.yml` },
  { kind: 'checklist' as const, title: 'Report a problem', copy: 'Something confusing, broken or slow? Say what you did and what you expected. Screenshots help.', action: 'Report a problem', href: `${REPO}/issues/new?template=bug.yml` },
  { kind: 'tools' as const, title: 'Ask for a tool', copy: 'Wish the agent could reach a service you use? Describe what it should do; we work out how.', action: 'Ask for a tool', href: `${REPO}/issues/new?template=plugin.yml` },
  { kind: 'terminal' as const, title: 'Suggest an idea', copy: 'Anything that would make Crumb easier or more useful for you, big or small.', action: 'Suggest an idea', href: `${REPO}/issues/new?template=feature.yml` },
]

const DEVELOPER_STEPS = [
  { title: 'Pick a first issue', copy: 'Issues labelled “good first issue” are small, well described and have a clear finish line.', href: `${REPO}/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22`, action: 'Browse first issues' },
  { title: 'Read the newcomer guide', copy: 'How the project is laid out, how to build it, and how a change gets reviewed and merged.', href: `${REPO}/blob/main/docs/NEWCOMERS.md`, action: 'Open the guide' },
  { title: 'Open a pull request', copy: 'Keep it small and focused. Every pull request gets a review with specific, friendly feedback.', href: `${REPO}/blob/main/CONTRIBUTING.md`, action: 'Contribution rules' },
]

export default function ContributePage() {
  return <><SiteHeader /><main className="story-page">
    <ChapterHero
      href="/contribute"
      eyebrow="Contribute"
      title="Make Crumb better. Most of the help it needs is not code."
      lead="Crumb is open source and built in public. The most useful thing you can share is how you work: the jobs you repeat, where you got stuck, what you wish it did. Developers are welcome too, and there is a gentle way in."
    >
      <div className="button-row">
        <a className="button" href="#no-code">Ways to help without code</a>
        <a className="button button-secondary" href="#developers">For developers</a>
      </div>
    </ChapterHero>

    <div className="container story-body">
      <PlainWords title="How it works">
        <p>Everything happens on GitHub, a free site where the project lives. Sign in, pick one of the forms below, and write in your own words. Someone from the project replies; there is no wrong way to ask.</p>
      </PlainWords>

      <section className="story-section" id="no-code">
        <h2 className="story-heading">Help without writing code</h2>
        <div className="card-grid card-grid-2">
          {NO_CODE.map(item => <a className="card card-link contribute-card" href={item.href} target="_blank" rel="noreferrer" key={item.title}>
            <Illustration kind={item.kind} className="contribute-art" />
            <div><h3>{item.title}</h3><p>{item.copy}</p><span>{item.action} ↗</span></div>
          </a>)}
        </div>
      </section>

      <section className="story-section">
        <h2 className="story-heading">Small things that help a lot</h2>
        <div className="card-grid card-grid-3">
          <article className="card"><h3>Star the project</h3><p>Stars help other people find Crumb on GitHub.</p><a className="text-link" href={REPO} target="_blank" rel="noreferrer">Star on GitHub ↗</a></article>
          <article className="card"><h3>Share what you made</h3><p>A short post about a job Crumb did for you shows others what is possible.</p></article>
          <article className="card"><h3>Fix a sentence</h3><p>Found a confusing line on this site or in the docs? Report it, or edit the page directly on GitHub.</p><a className="text-link" href={`${REPO}/tree/main/crumb.elixpo/app`} target="_blank" rel="noreferrer">Site source ↗</a></article>
        </div>
      </section>

      <section className="story-section" id="developers">
        <h2 className="story-heading">For developers</h2>
        <p className="story-intro">Crumb is written in Rust. You can build it and run the whole test suite without any accounts or keys.</p>
        <ol className="card-grid card-grid-3 numbered-cards">
          {DEVELOPER_STEPS.map((step, index) => <li className="card" key={step.title}>
            <span className="step-number">{index + 1}</span>
            <h3>{step.title}</h3>
            <p>{step.copy}</p>
            <a className="text-link" href={step.href} target="_blank" rel="noreferrer">{step.action} ↗</a>
          </li>)}
        </ol>
        <div className="code-panel">
          <p>Build and test from source:</p>
          <CommandLine command="git clone https://github.com/elixpo/crumb.elixpo && cd crumb.elixpo" />
          <CommandLine command="cargo test --workspace" />
          <CommandLine command="cargo run -p crumb-cli" />
        </div>
      </section>

      <section className="story-section story-end">
        <Illustration kind="people" className="story-end-art" />
        <h2>That&apos;s the whole story.</h2>
        <p>From a terminal that understands plain English, to skills, tools and the brain behind them, to the people who shape it. Start wherever suits you.</p>
        <div className="button-row">
          <Link className="button" href="/docs/getting-started">Install Crumb</Link>
          <Link className="button button-secondary" href="/">Back to the beginning</Link>
        </div>
      </section>
    </div>
  </main><SiteFooter /></>
}
