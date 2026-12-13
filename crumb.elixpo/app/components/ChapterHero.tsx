import type { ReactNode } from 'react'
import { ShaderBackdrop } from './ShaderBackdrop'
import { ChapterBar, ILLUSTRATION_FOR, Illustration, type IllustrationKind } from './Story'

/** The opening of a story chapter: where we are, what this page is about, and a drawing of it. */
export function ChapterHero({ href, eyebrow, title, lead, art, children }: {
  href: string
  /** Drawing for pages outside the six chapters; chapters use their own. */
  art?: IllustrationKind
  eyebrow: string
  title: ReactNode
  lead: ReactNode
  children?: ReactNode
}) {
  const kind = art ?? ILLUSTRATION_FOR[href]
  return <><ChapterBar href={href} /><header className="chapter-hero">
    <div className="chapter-hero-backdrop" aria-hidden="true"><ShaderBackdrop /></div>
    <div className="container">
      <div className="chapter-hero-grid">
        <div className="chapter-hero-copy">
          <p className="eyebrow">{eyebrow}</p>
          <h1>{title}</h1>
          <p className="lead">{lead}</p>
          {children}
        </div>
        {kind && <div className="chapter-hero-art"><Illustration kind={kind} /></div>}
      </div>
    </div>
  </header></>
}
