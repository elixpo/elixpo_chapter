'use client'

import { useState } from 'react'

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    document.body.appendChild(area)
    area.select()
    document.execCommand('copy')
    area.remove()
  }
}

export function CopyButton({ text, label = 'Copy', className = 'copy-button' }: { text: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false)
  return <button
    type="button"
    className={className}
    onClick={async () => { await copyText(text); setCopied(true); window.setTimeout(() => setCopied(false), 1600) }}
    aria-label={copied ? 'Copied' : `${label}: ${text}`}
  >
    {copied ? <><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7" /></svg>Copied</> : <><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="8" height="8" rx="1.5" /><path d="M3 10.5V4a1 1 0 0 1 1-1h6.5" /></svg>{label}</>}
  </button>
}

/** A single shell command with a copy button, laid out as one line. */
export function CommandLine({ command, prompt = '$' }: { command: string; prompt?: string }) {
  return <div className="command-line">
    <code><span className="command-prompt" aria-hidden="true">{prompt}</span>{command}</code>
    <CopyButton text={command} />
  </div>
}
