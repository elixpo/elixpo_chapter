'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'

export interface MoreLink {
  href: string
  label: string
  description: string
  external?: boolean
}

/** "More ▾" in the navbar: the pages that don't need a top-level slot. */
export function MoreMenu({ links }: { links: MoreLink[] }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const pathname = usePathname()
  useEffect(() => setOpen(false), [pathname])
  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    const focusOut = (event: FocusEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      trigger.current?.focus()
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('focusin', focusOut)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('focusin', focusOut)
      document.removeEventListener('keydown', escape)
    }
  }, [open])

  return <div className="more-menu" ref={root}>
    <button ref={trigger} type="button" className={`more-trigger${open ? ' open' : ''}`} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      More<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5" /></svg>
    </button>
    {open && <div className="more-popover">
      {links.map(link => link.external
        ? <a key={link.href} href={link.href} target="_blank" rel="noreferrer"><strong>{link.label} ↗</strong><span>{link.description}</span></a>
        : <Link key={link.href} href={link.href} className={pathname === link.href ? 'active' : ''}><strong>{link.label}</strong><span>{link.description}</span></Link>)}
    </div>}
  </div>
}
