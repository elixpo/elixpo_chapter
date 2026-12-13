'use client'

import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { GitHubStarPill } from '@/app/components/GitHubStarPill'
import { Illustration } from '@/app/components/Story'
import { DOCS_GROUPS, DOCS_PAGES, docsPage, docsSourcePath } from '@/lib/docs-nav'
import { LATEST_VERSION } from '@/lib/release'

const REPO = 'https://github.com/elixpo/crumb.elixpo'

/** Adds a copy button to every code block in the article. */
function useCodeCopyButtons(pathname: string) {
  useEffect(() => {
    const blocks = document.querySelectorAll<HTMLPreElement>('#docs-content pre')
    const added: HTMLButtonElement[] = []
    blocks.forEach(pre => {
      if (pre.querySelector('.code-copy')) return
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'code-copy'
      button.textContent = 'Copy'
      button.setAttribute('aria-label', 'Copy code')
      button.addEventListener('click', async () => {
        const text = pre.querySelector('code')?.innerText ?? pre.innerText
        try { await navigator.clipboard.writeText(text) } catch {
          const area = document.createElement('textarea'); area.value = text; document.body.appendChild(area); area.select(); document.execCommand('copy'); area.remove()
        }
        button.textContent = 'Copied'
        window.setTimeout(() => { button.textContent = 'Copy' }, 1500)
      })
      pre.appendChild(button)
      added.push(button)
    })
    return () => added.forEach(button => button.remove())
  }, [pathname])
}

/** Headings for "On this page", and which one is currently in view. */
function useOutline(pathname: string) {
  const [headings, setHeadings] = useState<Array<{ id: string; text: string; level: number }>>([])
  const [active, setActive] = useState('')
  useEffect(() => {
    const nodes = Array.from(document.querySelectorAll<HTMLElement>('#docs-content article h2, #docs-content article h3'))
    setHeadings(nodes.map(node => {
      if (!node.id) node.id = (node.textContent || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
      return { id: node.id, text: node.textContent || '', level: node.tagName === 'H3' ? 3 : 2 }
    }))
    setActive(nodes[0]?.id || '')
    const observer = new IntersectionObserver(entries => {
      const visible = entries.filter(entry => entry.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
      if (visible[0]) setActive(visible[0].target.id)
    }, { rootMargin: '-80px 0px -65% 0px' })
    nodes.forEach(node => observer.observe(node))
    return () => observer.disconnect()
  }, [pathname])
  return { headings, active }
}

function DocsSearch({ open, onClose }: { open: boolean; onClose: () => void }) {
  const router = useRouter()
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { if (open) { setQuery(''); setSelected(0); window.setTimeout(() => input.current?.focus(), 0) } }, [open])
  const results = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
    if (!terms.length) return DOCS_PAGES
    return DOCS_PAGES
      .map(page => {
        const title = page.title.toLowerCase()
        const haystack = `${page.title} ${page.description} ${page.keywords || ''} ${page.group}`.toLowerCase()
        const score = terms.reduce((total, term) => total + (title.includes(term) ? 3 : haystack.includes(term) ? 1 : -100), 0)
        return { page, score }
      })
      .filter(result => result.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(result => result.page)
  }, [query])
  if (!open) return null
  const go = (href: string) => { onClose(); router.push(href) }
  return <div className="docs-search-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="docs-search" role="dialog" aria-modal="true" aria-label="Search the docs">
      <div className="docs-search-input">
        <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="6" /><path d="m14 14 4 4" /></svg>
        <input
          ref={input}
          value={query}
          placeholder="Search the docs"
          onChange={event => { setQuery(event.target.value); setSelected(0) }}
          onKeyDown={event => {
            if (event.key === 'Escape') onClose()
            if (event.key === 'ArrowDown') { event.preventDefault(); setSelected(value => Math.min(value + 1, results.length - 1)) }
            if (event.key === 'ArrowUp') { event.preventDefault(); setSelected(value => Math.max(value - 1, 0)) }
            if (event.key === 'Enter' && results[selected]) go(results[selected].href)
          }}
          aria-label="Search the docs"
        />
        <kbd>Esc</kbd>
      </div>
      <ul className="docs-search-results" role="listbox">
        {results.map((page, index) => <li key={page.href} role="option" aria-selected={index === selected}>
          <button type="button" className={index === selected ? 'selected' : ''} onMouseEnter={() => setSelected(index)} onClick={() => go(page.href)}>
            <small>{page.group}</small><strong>{page.title}</strong><span>{page.description}</span>
          </button>
        </li>)}
        {!results.length && <li className="docs-search-empty">No guides match &ldquo;{query}&rdquo;. Try a command name, such as <code>exec</code> or <code>skills</code>.</li>}
      </ul>
    </div>
  </div>
}

function DocsPager({ pathname }: { pathname: string }) {
  const index = DOCS_PAGES.findIndex(page => page.href === pathname)
  if (index < 0) return null
  const previous = DOCS_PAGES[index - 1]
  const next = DOCS_PAGES[index + 1]
  return <nav className="docs-pager" aria-label="Previous and next guide">
    {previous ? <Link className="docs-pager-card" href={previous.href}><small>← Previous</small><strong>{previous.title}</strong></Link> : <span />}
    {next
      ? <Link className="docs-pager-card docs-pager-next" href={next.href}><Illustration kind={next.art} /><span><small>Next →</small><strong>{next.title}</strong></span></Link>
      : <Link className="docs-pager-card docs-pager-next" href="/contribute"><Illustration kind="people" /><span><small>You&apos;ve reached the end →</small><strong>Help make Crumb better</strong></span></Link>}
  </nav>
}

function PageFeedback({ pathname, title }: { pathname: string; title: string }) {
  const [answer, setAnswer] = useState<'yes' | 'no' | null>(null)
  useEffect(() => setAnswer(null), [pathname])
  const issue = `${REPO}/issues/new?template=bug.yml&title=${encodeURIComponent(`Docs: ${title}`)}`
  return <div className="docs-feedback">
    <div>
      <span>Was this page helpful?</span>
      {answer === null && <><button type="button" onClick={() => setAnswer('yes')}>Yes</button><button type="button" onClick={() => setAnswer('no')}>No</button></>}
      {answer === 'yes' && <em>Thanks for letting us know.</em>}
      {answer === 'no' && <em>Sorry about that. <a href={issue} target="_blank" rel="noreferrer">Tell us what was missing ↗</a></em>}
    </div>
    <a href={`${REPO}/edit/main/${docsSourcePath(pathname)}`} target="_blank" rel="noreferrer">Edit this page on GitHub ↗</a>
  </div>
}

export function DocsShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const router = useRouter()
  const [menuOpen, setMenuOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const page = docsPage(pathname)
  const { headings, active } = useOutline(pathname)
  useCodeCopyButtons(pathname)
  useEffect(() => setMenuOpen(false), [pathname])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = event.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)
      if ((event.key === 'k' && (event.metaKey || event.ctrlKey)) || (event.key === '/' && !typing)) {
        event.preventDefault()
        setSearchOpen(true)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  /** Back to the previous page when it was on this site, otherwise to the home page. */
  function goBack() {
    let sameSite = false
    try { sameSite = document.referrer !== '' && new URL(document.referrer).origin === window.location.origin } catch { /* no referrer */ }
    if (sameSite && window.history.length > 1) router.back()
    else router.push('/')
  }

  const copyForLlm = useCallback(async () => {
    const visibleContent = document.querySelector<HTMLElement>('#docs-content article')?.innerText.trim() || ''
    const payload = `# ${page?.title || 'Crumb documentation'}\nSource: ${window.location.href}\n\n${visibleContent}`
    try { await navigator.clipboard.writeText(payload) } catch {
      const area = document.createElement('textarea'); area.value = payload; document.body.appendChild(area); area.select(); document.execCommand('copy'); area.remove()
    }
    setCopied(true); window.setTimeout(() => setCopied(false), 2000)
  }, [page])

  return <div className="docs-frame">
    <header className="docs-header">
      <button className="docs-back" type="button" onClick={goBack} aria-label="Go back"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" /></svg>Back</button>
      <button className="docs-menu" type="button" onClick={() => setMenuOpen(value => !value)} aria-label="Toggle documentation menu" aria-expanded={menuOpen}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6h14M3 10h14M3 14h14" /></svg>
      </button>
      <Link className="docs-brand" href="/docs"><img src="/icon-192.png" alt="" /><b>Crumb</b><span>Docs</span></Link>
      <button className="docs-search-trigger" type="button" onClick={() => setSearchOpen(true)}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="6" /><path d="m14 14 4 4" /></svg>
        <span>Search docs</span><kbd>⌘K</kbd>
      </button>
      <nav className="docs-site-links" aria-label="Site">
        <Link href="/features">Features</Link><Link href="/skills">Skills</Link><Link href="/plugins">Plugins</Link><Link href="/connect">Connect</Link>
      </nav>
      <div className="docs-header-actions">
        <span className="version-chip">v{LATEST_VERSION}</span>
        <GitHubStarPill />
      </div>
    </header>
    <div className="docs-body">
      <aside className={`docs-sidebar ${menuOpen ? 'open' : ''}`}>
        <nav className="docs-nav" aria-label="Documentation">
          {DOCS_GROUPS.map(group => <div key={group.title}>
            <p>{group.title}</p>
            {group.pages.map(item => <Link key={item.href} href={item.href} className={pathname === item.href ? 'active' : ''} aria-current={pathname === item.href ? 'page' : undefined}>{item.title}</Link>)}
          </div>)}
        </nav>
      </aside>
      {menuOpen && <button className="docs-overlay" aria-label="Close documentation menu" onClick={() => setMenuOpen(false)} />}
      <main id="docs-content" className="docs-content">
        {page && <nav className="docs-breadcrumbs" aria-label="Breadcrumb">
          <Link href="/docs">Docs</Link><span aria-hidden="true">/</span><span>{page.group}</span>
          {pathname !== '/docs' && <><span aria-hidden="true">/</span><span aria-current="page">{page.title}</span></>}
          <button className="copy-llm" type="button" onClick={copyForLlm}>{copied ? 'Copied' : 'Copy page'}</button>
        </nav>}
        {children}
        <PageFeedback pathname={pathname} title={page?.title || 'Documentation'} />
        <DocsPager pathname={pathname} />
      </main>
      <aside className="docs-toc">
        {headings.length > 0 && <><p>On this page</p>{headings.map(heading => <a key={heading.id} href={`#${heading.id}`} className={`${heading.level === 3 ? 'sub' : ''} ${active === heading.id ? 'active' : ''}`}>{heading.text}</a>)}</>}
      </aside>
    </div>
    <DocsSearch open={searchOpen} onClose={() => setSearchOpen(false)} />
  </div>
}
