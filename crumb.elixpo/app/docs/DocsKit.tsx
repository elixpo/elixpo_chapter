import type { ReactNode } from 'react'

/* Building blocks for docs pages, in the style of mature developer docs:
   callouts, titled code blocks, option tables and step lists. */

const CALLOUT_LABEL = { note: 'Note', tip: 'Tip', warning: 'Warning', important: 'Important' } as const

export function Callout({ type = 'note', title, children }: { type?: keyof typeof CALLOUT_LABEL; title?: string; children: ReactNode }) {
  return <div className={`callout callout-${type}`} role="note">
    <span className="callout-icon" aria-hidden="true">{type === 'warning' ? '!' : type === 'tip' ? '★' : 'i'}</span>
    <div><strong>{title || CALLOUT_LABEL[type]}</strong><div className="callout-body">{children}</div></div>
  </div>
}

/** A code block with an optional file name or shell label. A copy button is added by the docs layout. */
export function Code({ title, children }: { title?: string; children: string }) {
  return <figure className="code-block">
    {title && <figcaption>{title}</figcaption>}
    <pre><code>{children}</code></pre>
  </figure>
}

/** A two- or three-column reference table: name, description, and an optional default. */
export function OptionTable({ head = ['Name', 'Description'], rows }: { head?: string[]; rows: ReactNode[][] }) {
  return <div className="option-table" role="table">
    <div className="option-row option-head" role="row" style={{ gridTemplateColumns: head.length === 3 ? 'minmax(0, 1fr) minmax(0, 2fr) minmax(0, 0.9fr)' : 'minmax(0, 1fr) minmax(0, 2.2fr)' }}>
      {head.map(cell => <span role="columnheader" key={cell}>{cell}</span>)}
    </div>
    {rows.map((row, index) => <div className="option-row" role="row" key={index} style={{ gridTemplateColumns: head.length === 3 ? 'minmax(0, 1fr) minmax(0, 2fr) minmax(0, 0.9fr)' : 'minmax(0, 1fr) minmax(0, 2.2fr)' }}>
      {row.map((cell, cellIndex) => <span role="cell" key={cellIndex}>{cell}</span>)}
    </div>)}
  </div>
}

/** Numbered steps with a line linking them. */
export function Steps({ children }: { children: ReactNode }) {
  return <ol className="doc-steps">{children}</ol>
}

export function Step({ title, children }: { title: string; children: ReactNode }) {
  return <li><strong>{title}</strong><div>{children}</div></li>
}
