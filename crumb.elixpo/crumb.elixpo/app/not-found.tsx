import Link from 'next/link'
import { ShaderBackdrop } from './components/ShaderBackdrop'
import { SiteFooter } from './components/SiteFooter'
import { SiteHeader } from './components/SiteHeader'
import { Illustration } from './components/Story'
import { CHAPTERS } from '@/lib/story'

export default function NotFound() {
  return <><SiteHeader /><main className="page page-with-shader">
    <div className="page-shader" aria-hidden="true"><ShaderBackdrop /></div>
    <div className="container narrow not-found">
      <Illustration kind="terminal" className="not-found-art" />
      <p className="eyebrow">404</p>
      <h1>This page isn&apos;t part of the story.</h1>
      <p className="lead">The link may be old, or the page may have moved. Pick up the story at any chapter:</p>
      <ol className="not-found-chapters">
        {CHAPTERS.map(chapter => <li key={chapter.href}><Link href={chapter.href}><small>{chapter.number}</small>{chapter.title}</Link></li>)}
      </ol>
      <div className="button-row"><Link className="button" href="/">Go home</Link><Link className="button button-secondary" href="/docs">Read the docs</Link></div>
    </div>
  </main><SiteFooter /></>
}
