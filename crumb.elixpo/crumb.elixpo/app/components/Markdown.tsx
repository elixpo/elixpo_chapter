import type { ReactNode } from 'react'

/*
 * A small Markdown renderer for skill files and package READMEs.
 *
 * It builds React elements and never sets HTML directly, so raw HTML in a
 * file is shown as text, not run. It covers what skills use: headings,
 * paragraphs, lists, block quotes, fenced code, tables, rules, and inline
 * code, bold, italics and links. Links are kept only for http(s), mailto,
 * in-page anchors and relative paths; relative paths resolve against
 * `linkBase` (the file's folder on GitHub).
 */

type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'code'; language: string; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'quote'; text: string }
  | { kind: 'table'; head: string[]; rows: string[][] }
  | { kind: 'rule' }

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/
const ORDERED_ITEM = /^\s*\d+[.)]\s+/
const TABLE_DIVIDER = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/

function splitRow(line: string) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim())
}

function startsBlock(line: string, next: string | undefined) {
  return /^\s*(#{1,6}\s|```|~~~|>)/.test(line)
    || LIST_ITEM.test(line)
    || /^\s*([-*_])(\s*\1){2,}\s*$/.test(line)
    || (line.includes('|') && next !== undefined && TABLE_DIVIDER.test(next))
}

function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) { index += 1; continue }
    const fence = /^\s*(```|~~~)\s*([\w+-]*)/.exec(line)
    if (fence) {
      const body: string[] = []
      index += 1
      while (index < lines.length && !lines[index].trim().startsWith(fence[1])) body.push(lines[index++])
      index += 1
      blocks.push({ kind: 'code', language: fence[2], text: body.join('\n') })
      continue
    }
    const heading = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2] })
      index += 1
      continue
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { blocks.push({ kind: 'rule' }); index += 1; continue }
    if (line.includes('|') && index + 1 < lines.length && TABLE_DIVIDER.test(lines[index + 1])) {
      const head = splitRow(line)
      const rows: string[][] = []
      index += 2
      while (index < lines.length && lines[index].includes('|') && lines[index].trim()) rows.push(splitRow(lines[index++]))
      blocks.push({ kind: 'table', head, rows })
      continue
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = []
      while (index < lines.length && /^\s*>/.test(lines[index])) body.push(lines[index++].replace(/^\s*>\s?/, ''))
      blocks.push({ kind: 'quote', text: body.join(' ') })
      continue
    }
    if (LIST_ITEM.test(line)) {
      const ordered = ORDERED_ITEM.test(line)
      const items: string[] = []
      while (index < lines.length) {
        const item = LIST_ITEM.exec(lines[index])
        if (item) { items.push(item[1]); index += 1; continue }
        // An indented line continues the previous item.
        if (items.length && /^\s{2,}\S/.test(lines[index])) { items[items.length - 1] += ` ${lines[index].trim()}`; index += 1; continue }
        break
      }
      blocks.push({ kind: 'list', ordered, items })
      continue
    }
    const body: string[] = []
    while (index < lines.length && lines[index].trim() && !(body.length && startsBlock(lines[index], lines[index + 1]))) body.push(lines[index++].trim())
    blocks.push({ kind: 'paragraph', text: body.join(' ') })
  }
  return blocks
}

function safeHref(href: string, linkBase?: string) {
  const value = href.trim()
  if (/^(https?:|mailto:)/i.test(value)) return value
  if (value.startsWith('#')) return value
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')) return null
  if (!linkBase) return null
  try {
    return new URL(value, linkBase.endsWith('/') ? linkBase : `${linkBase}/`).toString()
  } catch {
    return null
  }
}

const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|\*\*([^*]+)\*\*|__([^_]+)__|\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\*([^*\s][^*]*)\*|(?<![\w])_([^_\s][^_]*)_(?![\w])/g

function inline(text: string, linkBase: string | undefined, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let last = 0
  let count = 0
  for (const match of text.matchAll(INLINE)) {
    const start = match.index ?? 0
    if (start > last) nodes.push(text.slice(last, start))
    const key = `${keyPrefix}-${count++}`
    if (match[2] !== undefined) nodes.push(<code key={key}>{match[2].trim()}</code>)
    else if (match[3] !== undefined || match[4] !== undefined) nodes.push(<strong key={key}>{inline(match[3] ?? match[4], linkBase, key)}</strong>)
    else if (match[5] !== undefined) {
      const href = safeHref(match[6], linkBase)
      const label = inline(match[5], linkBase, key)
      nodes.push(href
        ? <a key={key} href={href} {...(href.startsWith('#') ? {} : { target: '_blank', rel: 'noreferrer nofollow' })}>{label}</a>
        : <span key={key}>{label}</span>)
    } else nodes.push(<em key={key}>{inline(match[7] ?? match[8], linkBase, key)}</em>)
    last = start + match[0].length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

function slugify(text: string) {
  return text.toLowerCase().replace(/[`*_[\]()]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

/**
 * Renders Markdown as React elements. `headingOffset` moves headings down so
 * a document's `#` does not compete with the page title.
 */
export function Markdown({ source, linkBase, headingOffset = 1 }: { source: string; linkBase?: string; headingOffset?: number }) {
  const blocks = parseBlocks(source)
  return <div className="markdown-body">
    {blocks.map((block, index) => {
      const key = `b${index}`
      switch (block.kind) {
        case 'heading': {
          const level = Math.min(6, block.level + headingOffset)
          const Tag = `h${level}` as 'h2'
          return <Tag key={key} id={slugify(block.text)}>{inline(block.text, linkBase, key)}</Tag>
        }
        case 'paragraph': return <p key={key}>{inline(block.text, linkBase, key)}</p>
        case 'code': return <pre key={key} data-language={block.language || undefined}><code>{block.text}</code></pre>
        case 'quote': return <blockquote key={key}><p>{inline(block.text, linkBase, key)}</p></blockquote>
        case 'rule': return <hr key={key} />
        case 'list': {
          const items = block.items.map((item, itemIndex) => <li key={itemIndex}>{inline(item, linkBase, `${key}-${itemIndex}`)}</li>)
          return block.ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>
        }
        case 'table': return <div className="markdown-table" key={key}><table>
          <thead><tr>{block.head.map((cell, cellIndex) => <th key={cellIndex}>{inline(cell, linkBase, `${key}-h${cellIndex}`)}</th>)}</tr></thead>
          <tbody>{block.rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}>{inline(cell, linkBase, `${key}-${rowIndex}-${cellIndex}`)}</td>)}</tr>)}</tbody>
        </table></div>
      }
    })}
  </div>
}
