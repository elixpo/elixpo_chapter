import Link from 'next/link'
import { ChapterHero } from '@/app/components/ChapterHero'
import { CommandLine } from '@/app/components/CopyButton'
import { SiteFooter } from '@/app/components/SiteFooter'
import { SiteHeader } from '@/app/components/SiteHeader'
import { SkillIcon } from '@/app/components/SkillIcon'
import { NextChapter, PlainWords } from '@/app/components/Story'
import { marketplacePackages } from '@/lib/marketplace'
import { pageMetadata } from '@/lib/seo'

const REPO = 'https://github.com/elixpo/crumb.elixpo'

export const metadata = pageMetadata({
  title: 'Skills',
  description: 'Skills are written instructions that teach Crumb\'s agent to do a job your way, every time. Install them from the marketplace.',
  path: '/skills',
  keywords: ['AI terminal skills', 'coding agent skills', 'terminal workflows', 'developer automation'],
})

const STEPS = [
  { title: 'Look around', copy: 'See every skill, what it is for and what it needs.', command: '/marketplace' },
  { title: 'Install one', copy: 'Crumb checks the files first. Nothing turns on yet.', command: '/marketplace install crumb/code-review' },
  { title: 'Turn it on', copy: 'Switch it on once you have read what it does. Off again any time.', command: '/skills load code-review' },
]

const PLANNED = [
  { icon: 'database' as const, title: 'Database helper', copy: 'Check database changes for likely mistakes and keep every change easy to review.' },
  { icon: 'repository' as const, title: 'Release helper', copy: 'Prepare releases and changelogs, leaving every publish step to you.' },
  { icon: 'incident' as const, title: 'Outage investigator', copy: 'Collect clues, build a timeline and suggest safe ways to recover.' },
]

const skills = marketplacePackages.filter(entry => entry.skills?.length)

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
        <a className="button button-secondary" href={`${REPO}/issues/new?template=skill.yml`} target="_blank" rel="noreferrer">Suggest a skill</a>
      </div>
    </ChapterHero>

    <div className="container story-body">
      <PlainWords>
        <p>Think of a skill as a <strong>recipe</strong>. Without one, the agent cooks with good general sense. With one, it follows the steps you trust, like &ldquo;always run the tests before saying it&apos;s done&rdquo;. Skills are plain text, so anyone can read exactly what one tells the agent to do.</p>
      </PlainWords>

      <section className="story-section">
        <h2 className="story-heading">Add a skill in three steps</h2>
        <p className="story-intro">Type these inside Crumb. Lines starting with <code>/</code> are Crumb&apos;s own commands.</p>
        <ol className="card-grid card-grid-3 numbered-cards">
          {STEPS.map((step, index) => <li className="card" key={step.title}>
            <span className="step-number">{index + 1}</span>
            <h3>{step.title}</h3>
            <p>{step.copy}</p>
            <CommandLine command={step.command} prompt="›" />
          </li>)}
        </ol>
      </section>

      <section className="story-section" id="available">
        <h2 className="story-heading">Available now</h2>
        <div className="card-grid card-grid-2">
          {skills.map(skill => <article className="card package-card" key={skill.id}>
            <div className="package-head"><SkillIcon kind="code" /><div><h3>{skill.display_name}</h3><code>{skill.id}</code></div><span className="version-chip">v{skill.version}</span></div>
            <p>{skill.description}</p>
            <CommandLine command={`/marketplace install ${skill.id}`} prompt="›" />
            {skill.skills?.[0] && <CommandLine command={`/skills load ${skill.skills[0].id}`} prompt="›" />}
          </article>)}
        </div>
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

      <section className="story-section help-band">
        <div>
          <h2>You don&apos;t need to code to write a skill.</h2>
          <p>Describe a job you repeat, give two or three example requests, and say what the agent should never do. That description is most of the skill; we help turn it into one.</p>
        </div>
        <div className="button-row">
          <a className="button" href={`${REPO}/issues/new?template=skill.yml`} target="_blank" rel="noreferrer">Describe a workflow</a>
          <Link className="button button-secondary" href="/contribute">Other ways to help</Link>
        </div>
      </section>

      <NextChapter href="/skills" />
    </div>
  </main><SiteFooter /></>
}
