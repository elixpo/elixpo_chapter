import Link from 'next/link'
import type { ReactNode } from 'react'
import { CHAPTERS, chapterFor, nextChapter } from '@/lib/story'

/**
 * The story's table of contents, pinned under the navbar on chapter pages:
 * every chapter by name, the ones already read ticked, the current one
 * highlighted. Neutral colours, so it never competes with the backdrop.
 */
export function ChapterBar({ href }: { href: string }) {
  const chapter = chapterFor(href)
  if (!chapter) return null
  return <nav className="story-progress" aria-label="The Crumb story">
    <div className="container story-progress-inner">
      <span className="story-progress-label">Chapter {chapter.number} of {CHAPTERS.length}</span>
      <ol>
        {CHAPTERS.map(item => {
          const state = item.number === chapter.number ? 'current' : item.number < chapter.number ? 'read' : ''
          return <li key={item.href}>
            <Link href={item.href} className={state} aria-current={state === 'current' ? 'step' : undefined}>
              <span className="story-progress-step" aria-hidden="true">{state === 'read' ? '✓' : item.number}</span>
              <span className="story-progress-title">{item.title}</span>
            </Link>
          </li>
        })}
      </ol>
      <span className="story-progress-meter" aria-hidden="true"><i style={{ width: `${(chapter.number / CHAPTERS.length) * 100}%` }} /></span>
    </div>
  </nav>
}

/** The end of a page: where the story goes next. */
export function NextChapter({ href }: { href: string }) {
  const next = nextChapter(href)
  if (!next) return null
  return <Link className="next-chapter" href={next.href}>
    <Illustration kind={ILLUSTRATION_FOR[next.href]} />
    <span className="next-chapter-text">
      <small>Next · Chapter {next.number}</small>
      <strong>{next.title}</strong>
      <span>{next.hook}</span>
    </span>
    <span className="next-chapter-arrow" aria-hidden="true">→</span>
  </Link>
}

/** A short explanation for people who don't use terminals every day. */
export function PlainWords({ title = 'In plain words', children }: { title?: string; children: ReactNode }) {
  return <aside className="plain-words">
    <span className="plain-words-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24"><path d="M12 3a6 6 0 0 0-3.5 10.9V16h7v-2.1A6 6 0 0 0 12 3Z" /><path d="M9.5 19h5M10.5 21.5h3" /></svg>
    </span>
    <div><strong>{title}</strong><div>{children}</div></div>
  </aside>
}

export type IllustrationKind = 'terminal' | 'checklist' | 'recipe' | 'tools' | 'plug' | 'people' | 'shield' | 'key' | 'book'

export const ILLUSTRATION_FOR: Record<string, IllustrationKind> = {
  '/': 'terminal', '/features': 'checklist', '/skills': 'recipe', '/plugins': 'tools', '/connect': 'plug', '/contribute': 'people',
}

/** Simple line drawings, one per chapter, in the site's ink and accent colours. */
export function Illustration({ kind, className = '' }: { kind: IllustrationKind; className?: string }) {
  const drawings: Record<IllustrationKind, ReactNode> = {
    terminal: <>
      <rect x="10" y="16" width="100" height="70" rx="10" className="il-fill" />
      <rect x="10" y="16" width="100" height="70" rx="10" />
      <path d="M10 32h100" /><circle cx="20" cy="24" r="2.5" className="il-dot" /><circle cx="29" cy="24" r="2.5" /><circle cx="38" cy="24" r="2.5" />
      <path d="m24 48 9 7-9 7" className="il-accent" /><path d="M40 62h22" />
      <path d="M72 46h26M72 56h18" className="il-soft" />
    </>,
    checklist: <>
      <rect x="22" y="10" width="76" height="84" rx="10" className="il-fill" />
      <rect x="22" y="10" width="76" height="84" rx="10" />
      <path d="m34 33 5 5 9-10M34 55l5 5 9-10" className="il-accent" />
      <path d="M56 34h30M56 56h24" /><rect x="34" y="72" width="12" height="12" rx="3" /><path d="M56 78h20" className="il-soft" />
    </>,
    recipe: <>
      <path d="M30 14h52l12 12v66H30z" className="il-fill" /><path d="M30 14h52l12 12v66H30z" /><path d="M82 14v12h12" />
      <path d="M42 38h40M42 50h40M42 62h26" /><circle cx="42" cy="78" r="4" className="il-accent" /><path d="M52 78h24" className="il-soft" />
    </>,
    tools: <>
      <rect x="14" y="56" width="92" height="34" rx="8" className="il-fill" /><rect x="14" y="56" width="92" height="34" rx="8" />
      <path d="M36 56V44a8 8 0 0 1 8-8h32a8 8 0 0 1 8 8v12" />
      <path d="m44 18 10 10-4 4-10-10a6 6 0 0 1 4-4Z" className="il-accent" /><path d="m52 30 16 16" className="il-accent" />
      <path d="M78 14v22M72 20h12" /><path d="M30 73h60" className="il-soft" />
    </>,
    plug: <>
      <rect x="12" y="34" width="36" height="36" rx="10" className="il-fill" /><rect x="12" y="34" width="36" height="36" rx="10" />
      <rect x="72" y="34" width="36" height="36" rx="10" className="il-fill" /><rect x="72" y="34" width="36" height="36" rx="10" />
      <path d="M48 52h24" strokeDasharray="4 4" className="il-accent" /><circle cx="60" cy="52" r="6" className="il-accent il-fill-accent" />
      <path d="M24 52h12M84 46v12M90 46v12" />
    </>,
    people: <>
      <circle cx="40" cy="38" r="12" className="il-fill" /><circle cx="40" cy="38" r="12" />
      <circle cx="80" cy="38" r="12" className="il-fill" /><circle cx="80" cy="38" r="12" />
      <path d="M18 88c2-14 11-22 22-22s20 8 22 22M58 88c2-14 11-22 22-22s20 8 22 22" />
      <path d="M60 22c3-6 11-6 13 0 2 6-8 11-13 15-5-4-15-9-13-15 2-6 10-6 13 0Z" className="il-accent il-fill-accent" />
    </>,
    shield: <>
      <path d="M60 10 26 24v24c0 21 14 36 34 44 20-8 34-23 34-44V24L60 10Z" className="il-fill" />
      <path d="M60 10 26 24v24c0 21 14 36 34 44 20-8 34-23 34-44V24L60 10Z" />
      <path d="m45 52 10 10 20-22" className="il-accent" /><path d="M40 30h12" className="il-soft" />
    </>,
    key: <>
      <circle cx="40" cy="50" r="20" className="il-fill" /><circle cx="40" cy="50" r="20" />
      <circle cx="40" cy="50" r="7" className="il-accent il-fill-accent" />
      <path d="M60 50h44M92 50v12M82 50v8" /><path d="M14 22h16" className="il-soft" />
    </>,
    book: <>
      <path d="M60 24c-12-8-28-10-42-8v66c14-2 30 0 42 8 12-8 28-10 42-8V16c-14-2-30 0-42 8Z" className="il-fill" />
      <path d="M60 24c-12-8-28-10-42-8v66c14-2 30 0 42 8 12-8 28-10 42-8V16c-14-2-30 0-42 8Z" />
      <path d="M60 24v66" /><path d="M28 34h20M28 46h20" className="il-soft" /><path d="M72 34h20M72 46h14" className="il-accent" />
    </>,
  }
  return <svg className={`illustration ${className}`} viewBox="0 0 120 100" aria-hidden="true">{drawings[kind]}</svg>
}
