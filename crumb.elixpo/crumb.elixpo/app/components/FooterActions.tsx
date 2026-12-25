'use client'

import { useState } from 'react'
import { copyText } from './CopyButton'
import { GitHubStarPill } from './GitHubStarPill'

const EMAIL = 'hello@elixpo.com'

export function FooterActions() {
  const [copied, setCopied] = useState(false)

  return <div className="footer-actions">
    <GitHubStarPill label="Star on GitHub" />
    <button className="pill" type="button" onClick={async () => { await copyText(EMAIL); setCopied(true); window.setTimeout(() => setCopied(false), 1600) }}>
      {copied ? 'Email copied' : EMAIL}
    </button>
  </div>
}
