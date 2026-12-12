'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useState } from 'react'

export function MobileNav({ links, signedIn }: { links: Array<{ href: string; label: string }>; signedIn: boolean }) {
  const [open, setOpen] = useState(false)
  const pathname = usePathname()
  useEffect(() => setOpen(false), [pathname])
  useEffect(() => {
    if (!open) return
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [open])

  return <div className="mobile-nav">
    <button type="button" className="menu-toggle" aria-expanded={open} aria-controls="mobile-menu" aria-label={open ? 'Close menu' : 'Open menu'} onClick={() => setOpen(value => !value)}>
      <svg viewBox="0 0 20 20" aria-hidden="true">{open ? <path d="m5 5 10 10M15 5 5 15" /> : <path d="M3 6h14M3 10h14M3 14h14" />}</svg>
    </button>
    {open && <nav id="mobile-menu" className="mobile-menu" aria-label="Main">
      {links.map(link => <Link key={link.href} href={link.href} className={pathname === link.href ? 'active' : ''}>{link.label}</Link>)}
      <a href="https://github.com/elixpo/crumb.elixpo" target="_blank" rel="noreferrer">GitHub ↗</a>
      {!signedIn && <Link className="button" href="/login">Sign in</Link>}
    </nav>}
  </div>
}
