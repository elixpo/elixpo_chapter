'use client'

import { useEffect, useState } from 'react'
import { GitHubIcon } from './GitHubIcon'

const REPO = 'https://github.com/elixpo/crumb.elixpo'

function compact(value: number) {
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}

/** "GitHub ★ 123" link to the repository. The count loads after the page. */
export function GitHubStarPill({ label = 'GitHub' }: { label?: string }) {
  const [stars, setStars] = useState<number | null>(null)
  useEffect(() => {
    let active = true
    fetch('/api/github/stars')
      .then(response => response.ok ? response.json() : null)
      .then(data => { if (active && typeof data?.stars === 'number') setStars(data.stars) })
      .catch(() => undefined)
    return () => { active = false }
  }, [])

  return <a className="star-pill" href={REPO} target="_blank" rel="noreferrer" aria-label={stars === null ? `${label}: star Crumb on GitHub` : `${label}: ${stars} stars on GitHub`}>
    <span className="star-pill-label"><GitHubIcon size={16} />{label}</span>
    <span className="star-pill-count"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.3l-3.8 2 .7-4.3-3.1-3 4.3-.6L8 1.5Z" /></svg>{stars === null ? 'Star' : compact(stars)}</span>
  </a>
}
