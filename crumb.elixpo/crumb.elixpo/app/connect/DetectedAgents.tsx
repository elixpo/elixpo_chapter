'use client'

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { BrandIcon, type BrandSlug, type GlyphName } from '@/app/components/BrandIcon'
import { CommandLine, CopyButton } from '@/app/components/CopyButton'
import catalog from '@/lib/agent-recommendations.json'

/**
 * The agents `crumb connectors detect` knows, from the data file the CLI
 * embeds too. Their recommendations are listed for everyone; agents named in
 * the URL fragment (`#detected=claude,codex`, written by
 * `crumb connectors detect --open`) move to the top with a badge.
 *
 * The fragment is read here, in the browser, and nowhere else: browsers never
 * send it to the server, and this component sends it nowhere either. Only ids
 * from the data file are kept; anything else in it is ignored.
 */

interface Snippet { language: string; file?: string; text: string }
interface Recommendation { kind: string; title: string; summary: string; availability?: string; snippet: Snippet; docs: string }
interface AgentEntry { id: string; name: string; docs: string; note?: string; recommendations: Recommendation[] }

const AGENTS: AgentEntry[] = catalog.agents
const KNOWN = new Set(AGENTS.map(agent => agent.id))

type Icon = { brand: BrandSlug } | { glyph: GlyphName }

const ICONS: Record<string, Icon> = {
  claude: { brand: 'claude' },
  gemini: { brand: 'googlegemini' },
  opencode: { brand: 'opencode' },
  zed: { brand: 'zedindustries' },
}

/** The known agent ids in `#detected=…`, in order and without repeats. */
function detectedIds(hash: string): string[] {
  const match = /^#detected=([a-z,-]{0,200})$/.exec(hash)
  if (!match) return []
  return [...new Set(match[1].split(',').filter(id => KNOWN.has(id)))]
}

function subscribe(onChange: () => void) {
  window.addEventListener('hashchange', onChange)
  return () => window.removeEventListener('hashchange', onChange)
}

function SnippetBlock({ snippet }: { snippet: Snippet }) {
  if (snippet.file) {
    return <div className="config-block">
      <div className="config-block-head"><code>{snippet.file}</code><CopyButton text={snippet.text} /></div>
      <pre><code>{snippet.text}</code></pre>
    </div>
  }
  const prompt = snippet.language === 'claude' ? '›' : '$'
  return <>{snippet.text.split('\n').map(line => <CommandLine key={line} command={line} prompt={prompt} />)}</>
}

function AgentRow({ agent, found }: { agent: AgentEntry; found: boolean }) {
  const icon = ICONS[agent.id] ?? { glyph: 'terminal' }
  return <li className={`connector-row agent-row${found ? ' is-found' : ''}`} id={`agent-${agent.id}`}>
    {'brand' in icon ? <BrandIcon brand={icon.brand} /> : <BrandIcon glyph={icon.glyph} />}
    <div className="connector-row-body">
      <h3>{agent.name}{found && <span className="status-chip ok">Found on your machine</span>}</h3>
      {agent.note && <p>{agent.note}</p>}
      {agent.recommendations.length > 0 && <div className="agent-recs">
        {agent.recommendations.map(recommendation => <div className="agent-rec" key={recommendation.title}>
          <h4>{recommendation.title}{recommendation.availability && <span className="connector-tag soon">{recommendation.availability}</span>}</h4>
          <p>{recommendation.summary} <a href={recommendation.docs} target="_blank" rel="noreferrer">Docs ↗</a></p>
          <SnippetBlock snippet={recommendation.snippet} />
        </div>)}
      </div>}
    </div>
    <div className="connector-row-action">
      <a className="button button-secondary button-small" href={agent.docs} target="_blank" rel="noreferrer">{agent.name} docs ↗</a>
    </div>
  </li>
}

export function DetectedAgents() {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash, () => '')
  const detected = useMemo(() => detectedIds(hash), [hash])
  const found = new Set(detected)
  const ordered = [
    ...detected.map(id => AGENTS.find(agent => agent.id === id)).filter((agent): agent is AgentEntry => Boolean(agent)),
    ...AGENTS.filter(agent => !found.has(agent.id)),
  ]
  const anyFound = detected.length > 0

  useEffect(() => {
    if (anyFound) document.getElementById('your-agents')?.scrollIntoView()
  }, [anyFound])

  return <>
    {anyFound
      ? <div className="connector-notice" role="status">Found on your machine: {detected.map(id => AGENTS.find(agent => agent.id === id)?.name).join(', ')}. This came from the link <code>crumb connectors detect --open</code> opened; it stays in your browser.</div>
      : <div className="connector-switch">
        <div>
          <h3>Detect on my machine</h3>
          <p className="muted">Run this in a terminal. Crumb checks your <code>PATH</code> and the agents&apos; config folders on your machine, prints what it found, and opens this page with those agents at the top. Nothing is uploaded: only the agent names go into the part of the link after <code>#</code>, which your browser never sends to our server.</p>
        </div>
        <CommandLine command="crumb connectors detect --open" />
      </div>}
    <ul className="connector-list">
      {ordered.map(agent => <AgentRow key={agent.id} agent={agent} found={found.has(agent.id)} />)}
    </ul>
  </>
}
