'use client'

import Link from 'next/link'
import { useMemo, useState } from 'react'
import { CommandLine } from '@/app/components/CopyButton'
import type { CatalogCard, CatalogSource, CatalogType } from '@/lib/catalog'

const SOURCES: Array<[CatalogSource, string]> = [['bundled', 'Built in'], ['community', 'Community'], ['marketplace', 'Marketplace']]
const TYPES: Array<[CatalogType | 'all', string]> = [['all', 'All'], ['skill', 'Skills'], ['plugin', 'Plugins']]

function matches(entry: CatalogCard, query: string) {
  if (!query) return true
  const haystack = [entry.name, entry.id, entry.description, entry.author, entry.category, entry.license].join(' ').toLowerCase()
  return query.toLowerCase().split(/\s+/).filter(Boolean).every(term => haystack.includes(term))
}

export function CatalogBrowser({ entries, initialType = 'all', contributeHref }: { entries: CatalogCard[]; initialType?: CatalogType | 'all'; contributeHref: string }) {
  const [query, setQuery] = useState('')
  const [type, setType] = useState<CatalogType | 'all'>(initialType)
  const [source, setSource] = useState<CatalogSource | 'all'>('all')
  const [category, setCategory] = useState('all')

  const categories = useMemo(() => [...new Set(entries.map(entry => entry.category))].sort(), [entries])
  const visible = entries.filter(entry =>
    (type === 'all' || entry.type === type)
    && (source === 'all' || entry.source === source)
    && (category === 'all' || entry.category === category)
    && matches(entry, query.trim()))
  const filtered = query.trim() !== '' || type !== initialType || source !== 'all' || category !== 'all'

  function reset() {
    setQuery('')
    setType(initialType)
    setSource('all')
    setCategory('all')
  }

  return <div className="catalog">
    <div className="catalog-controls" role="search">
      <label className="catalog-search">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
        <span className="sr-only">Search skills and plugins</span>
        <input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search by name, job or author" />
      </label>
      <div className="catalog-filters">
        <div className="segmented catalog-type" role="group" aria-label="Type">
          {TYPES.map(([value, label]) => <button type="button" key={value} className={type === value ? 'active' : ''} aria-pressed={type === value} onClick={() => setType(value)}>{label}</button>)}
        </div>
        <label className="catalog-select">
          <span>Source</span>
          <select value={source} onChange={event => setSource(event.target.value as CatalogSource | 'all')}>
            <option value="all">Any source</option>
            {SOURCES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="catalog-select">
          <span>Category</span>
          <select value={category} onChange={event => setCategory(event.target.value)}>
            <option value="all">Any category</option>
            {categories.map(value => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
      </div>
      <p className="catalog-count" aria-live="polite">
        {visible.length} of {entries.length} {entries.length === 1 ? 'entry' : 'entries'}
        {filtered && <button type="button" className="catalog-reset" onClick={reset}>Clear filters</button>}
      </p>
    </div>

    {visible.length === 0
      ? <div className="catalog-empty">
          <h3>Nothing matches yet.</h3>
          <p>No skill or plugin fits these filters. If you need one, describe the job and we will help turn it into a skill.</p>
          <div className="button-row">
            {filtered && <button type="button" className="button button-secondary button-small" onClick={reset}>Clear filters</button>}
            <Link className="button button-small" href={contributeHref}>Contribute a skill</Link>
          </div>
        </div>
      : <ul className="card-grid card-grid-2 catalog-grid">
          {visible.map(entry => <li key={`${entry.type}:${entry.slug}`} className="card package-card catalog-card">
            <div className="package-head">
              <div>
                <h3><Link href={entry.href}>{entry.name}</Link></h3>
                <code>{entry.id}</code>
              </div>
              <span className="version-chip">{entry.version ? `v${entry.version}` : 'with Crumb'}</span>
            </div>
            <p>{entry.summary}</p>
            <div className="catalog-tags">
              <span className={`connector-tag catalog-source-${entry.source}`}>{SOURCES.find(([value]) => value === entry.source)?.[1]}</span>
              <span className="connector-tag">{entry.type === 'skill' ? 'Skill' : 'Plugin'}</span>
              <span className="connector-tag">{entry.category}</span>
            </div>
            <dl className="catalog-facts">
              <div><dt>Author</dt><dd>{entry.author}</dd></div>
              <div><dt>Licence</dt><dd>{entry.license}</dd></div>
              <div><dt>Contains</dt><dd>{entry.contentsSummary.join(', ') || 'Nothing listed'}</dd></div>
            </dl>
            <CommandLine command={entry.install.commands[0]} prompt={entry.install.commands[0].startsWith('/') || entry.install.commands[0].startsWith('@') ? '›' : '$'} />
            <Link className="catalog-more" href={entry.href}>Details and full instructions →</Link>
          </li>)}
        </ul>}
  </div>
}
