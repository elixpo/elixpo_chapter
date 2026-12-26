import Link from 'next/link'
import { ChapterHero } from '@/app/components/ChapterHero'
import { CommandLine } from '@/app/components/CopyButton'
import { SiteFooter } from '@/app/components/SiteFooter'
import { SiteHeader } from '@/app/components/SiteHeader'
import { CatalogBrowser } from '@/app/components/CatalogBrowser'
import { SkillIcon } from '@/app/components/SkillIcon'
import { NextChapter } from '@/app/components/Story'
import { CONTRIBUTING_URL, NEW_SKILL_ISSUE_URL, SKILL_ISSUES_URL, catalogCards } from '@/lib/catalog'
import { pageMetadata } from '@/lib/seo'

export const metadata = pageMetadata({
  title: 'Skills',
  description: 'Skills are written instructions that teach Crumb\'s agent to do a job your way, every time. Install them from the marketplace.',
  path: '/skills',
  keywords: ['AI terminal skills', 'coding agent skills', 'terminal workflows', 'developer automation'],
})

const STEPS = [
  { title: 'Look around', copy: 'Search the catalog from your shell, or browse it below.', command: 'crumb skill search review' },
  { title: 'Install one', copy: 'Crumb checks the files first. Nothing turns on yet.', command: 'crumb skill install crumb/code-review' },
  { title: 'Turn it on', copy: 'Switch it on once you have read what it does. Off again any time.', command: 'crumb skill enable code-review' },
]

const PLANNED = [
  { icon: 'database' as const, title: 'Database helper', copy: 'Check database changes for likely mistakes and keep every change easy to review.' },
  { icon: 'repository' as const, title: 'Release helper', copy: 'Prepare releases and changelogs, leaving every publish step to you.' },
  { icon: 'incident' as const, title: 'Outage investigator', copy: 'Collect clues, build a timeline and suggest safe ways to recover.' },
]

const cards = catalogCards()

export default function SkillsPage() {
  return <><SiteHeader /><main className="story-page">
    <ChapterHero
      href="/skills"
      eyebrow="Skills"
      title="Teach Crumb to do a job your way, every time."
      lead="A skill is a short set of written instructions for one kind of job: what to look at, which steps to take, and when to stop and ask you. Install one from the marketplace and the agent follows it whenever that job comes up."
    >
      <div className="button-row">
        <a className="button" href="#available">See available skills</a>
        <Link className="button button-secondary" href="/docs/write-a-skill">Write a skill</Link>
      </div>
    </ChapterHero>

    <div className="container story-body">
      <div className="page-intro">
        <p>Think of a skill as a <strong>recipe</strong>. Without one, the agent cooks with good general sense. With one, it follows the steps you trust, like &ldquo;always run the tests before saying it&apos;s done&rdquo;. Skills are plain text, so anyone can read exactly what one tells the agent to do.</p>
      </div>

      <section className="story-section">
        <h2 className="story-heading">Add a skill in three steps</h2>
        <p className="story-intro">Run these in your shell. Inside Crumb, the same commands start with <code>/skill</code>.</p>
        <ol className="card-grid card-grid-3 numbered-cards">
          {STEPS.map((step, index) => <li className="card" key={step.title}>
            <span className="step-number">{index + 1}</span>
            <h3>{step.title}</h3>
            <p>{step.copy}</p>
            <CommandLine command={step.command} />
          </li>)}
        </ol>
      </section>

      <section className="story-section" id="available">
        <h2 className="story-heading">Browse skills and plugins</h2>
        <p className="story-intro">Built-in skills ship with Crumb. Community skills are written by others and ship with Crumb too. Marketplace packages are installed when you ask. Open any entry to read exactly what it tells the agent.</p>
        <CatalogBrowser entries={cards} initialType="skill" contributeHref="#contribute" />
      </section>

      <section className="story-section">
        <h2 className="story-heading">Coming next</h2>
        <p className="story-intro">These are being shaped now. If one matches how you work, your example requests help us get it right.</p>
        <div className="card-grid card-grid-3">
          {PLANNED.map(skill => <article className="card" key={skill.title}>
            <div className="package-head"><SkillIcon kind={skill.icon} /><div><h3>{skill.title}</h3></div><span className="status-chip">Planned</span></div>
            <p>{skill.copy}</p>
          </article>)}
        </div>
      </section>

      <section className="story-section help-band" id="contribute">
        <div>
          <h2>Contribute a skill.</h2>
          <p>A skill is one Markdown file, so you don&apos;t need to write code. Send one as a pull request, or describe a job you repeat and we will help turn it into a skill. Open requests carry the <code>skill-request</code> label.</p>
        </div>
        <div className="button-row">
          <Link className="button" href="/docs/write-a-skill">Write a skill</Link>
          <a className="button button-secondary" href={NEW_SKILL_ISSUE_URL} target="_blank" rel="noreferrer">Request a skill</a>
          <a className="button button-secondary" href={SKILL_ISSUES_URL} target="_blank" rel="noreferrer">Open requests</a>
          <a className="button button-secondary" href={CONTRIBUTING_URL} target="_blank" rel="noreferrer">Contributing guide</a>
        </div>
      </section>

      <NextChapter href="/skills" />
    </div>
  </main><SiteFooter /></>
}
