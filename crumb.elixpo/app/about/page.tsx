import Link from 'next/link'
import { ChapterHero } from '@/app/components/ChapterHero'
import { SiteFooter } from '@/app/components/SiteFooter'
import { SiteHeader } from '@/app/components/SiteHeader'
import { Illustration, PlainWords, type IllustrationKind } from '@/app/components/Story'
import { pageMetadata } from '@/lib/seo'

const REPO = 'https://github.com/elixpo/crumb.elixpo'

export const metadata = pageMetadata({
  title: 'About',
  description: 'Why Crumb exists, the promises it is built on, and the people and projects behind it.',
  path: '/about',
  keywords: ['about Crumb', 'open source AI terminal', 'Elixpo', 'Rust terminal agent'],
})

const PROMISES: Array<{ art: IllustrationKind; title: string; copy: string }> = [
  { art: 'terminal', title: 'Your commands never need AI', copy: 'Anything you would type in a normal terminal runs as is, instantly, with no model and no network involved.' },
  { art: 'shield', title: 'The model can\'t give itself permission', copy: 'The agent can ask to do something. Only you, or the rules you set, can say yes.' },
  { art: 'key', title: 'Keys stay out of the terminal', copy: 'Accounts are connected in the browser. Secrets are never written to history, logs or the agent\'s memory.' },
  { art: 'checklist', title: 'It still works when AI doesn\'t', copy: 'No network, no model, a broken plugin: Crumb is still a fully working terminal.' },
]

const TIMELINE = [
  { title: 'Built in the open', copy: 'Every design decision, issue and change is public on GitHub, and anyone can follow or join the work.' },
  { title: 'Packaged by Debian', copy: 'Crumb is in Debian, built from source by Debian itself, and from there reaches Ubuntu and other distributions.' },
  { title: 'On every desktop', copy: 'Releases for Linux, macOS and Windows, through an install script, Homebrew, Scoop and apt.' },
  { title: 'Shaped by its users', copy: 'Skills and tools grow from the workflows people describe, most of them written without code.' },
]

export default function AboutPage() {
  return <><SiteHeader /><main className="story-page">
    <ChapterHero
      href="/about"
      eyebrow="About"
      title="Why Crumb exists."
      lead="AI can be a real help at the terminal. But most tools either take over your shell or act without asking. Crumb is the other way round: your terminal stays yours, and the agent works beside it, in the open, on your terms."
      art="people"
    >
      <div className="button-row">
        <Link className="button" href="/">Read the story from the start</Link>
        <Link className="button button-secondary" href="/contribute">Get involved</Link>
      </div>
    </ChapterHero>

    <div className="container story-body">
      <PlainWords title="Crumb in one paragraph">
        <p>Crumb is a terminal, the text window where you give your computer instructions, with an assistant built in. Type commands and they run as always. Ask a question in plain English and the assistant reads your files, does the steps and checks its work, asking you first before anything risky. It is free, open source and made by Elixpo.</p>
      </PlainWords>

      <section className="story-section">
        <h2 className="story-heading">The problem</h2>
        <p className="story-intro">AI assistants for the terminal tend to fall into two camps. Some replace your shell with their own, so familiar commands behave differently. Others run with all of your permissions and act first, explain later. Neither feels safe to leave running on a real project.</p>
      </section>

      <section className="story-section">
        <h2 className="story-heading">Four promises Crumb is built on</h2>
        <p className="story-intro">These are not settings. They are how the program is put together, written into the project&apos;s rules for every contributor.</p>
        <div className="card-grid card-grid-2">
          {PROMISES.map(item => <article className="card promise-card" key={item.title}>
            <Illustration kind={item.art} className="promise-art" />
            <div><h3>{item.title}</h3><p>{item.copy}</p></div>
          </article>)}
        </div>
      </section>

      <section className="story-section">
        <h2 className="story-heading">Where it is today</h2>
        <ol className="timeline">
          {TIMELINE.map(item => <li key={item.title}><strong>{item.title}</strong><span>{item.copy}</span></li>)}
        </ol>
      </section>

      <section className="story-section">
        <h2 className="story-heading">Who makes it</h2>
        <p className="story-intro">Crumb is developed by <a className="text-link" href="https://elixpo.com" target="_blank" rel="noreferrer">Elixpo</a> and contributors, written in Rust, and released under the MIT license. The AI models come from <a className="text-link" href="https://pollinations.ai" target="_blank" rel="noreferrer">Pollinations</a>, an open-source AI platform.</p>
      </section>

      <section className="story-section help-band">
        <div>
          <h2>The next part of the story is yours.</h2>
          <p>Try it, tell us where it helped and where it got in the way, or describe a job you would like it to learn.</p>
        </div>
        <div className="button-row">
          <Link className="button" href="/contribute">Ways to help</Link>
          <a className="button button-secondary" href={REPO} target="_blank" rel="noreferrer">See the source</a>
        </div>
      </section>
    </div>
  </main><SiteFooter /></>
}
