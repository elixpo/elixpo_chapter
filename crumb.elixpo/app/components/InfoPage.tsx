import Link from 'next/link'
import type { ReactNode } from 'react'
import { ChapterHero } from './ChapterHero'
import { SiteFooter } from './SiteFooter'
import { SiteHeader } from './SiteHeader'
import { PlainWords, type IllustrationKind } from './Story'

/** Text pages (privacy, terms) in the same story layout as the chapters. */
export function InfoPage({ href, eyebrow, title, intro, art = 'book', summary, children }: {
  href: string
  eyebrow: string
  title: string
  intro: string
  art?: IllustrationKind
  /** A short plain-language summary shown before the full text. */
  summary?: ReactNode
  children: ReactNode
}) {
  return <><SiteHeader /><main className="story-page">
    <ChapterHero href={href} eyebrow={eyebrow} title={title} lead={intro} art={art} />
    <div className="container narrow story-body">
      {summary && <PlainWords title="The short version">{summary}</PlainWords>}
      <article className="prose story-prose">{children}</article>
      <p className="page-foot">Questions? Write to <a href="mailto:hello@elixpo.com">hello@elixpo.com</a> or <Link href="/contribute">open an issue</Link>.</p>
    </div>
  </main><SiteFooter /></>
}
