import index from '@/lib/generated/catalog-index.json'

/*
 * Skills and plugins listed on the site. The index is generated from the
 * repository by `.github/scripts/build-catalog-index.mjs` (bundled skills in
 * skills/, marketplace packages in marketplace/) and committed, so every
 * page that reads it is generated at build time.
 */

export type CatalogSource = 'bundled' | 'community' | 'marketplace'
export type CatalogType = 'skill' | 'plugin'

export interface CatalogContents {
  skills: number
  commands: number
  agents: number
  hooks: number
  mcp_servers: number
}

export interface CatalogEntry {
  slug: string
  id: string
  name: string
  summary: string
  description: string
  author: string
  license: string
  /** Null for skills that ship inside Crumb and follow its version. */
  version: string | null
  source: CatalogSource
  type: CatalogType
  category: string
  capabilities: string[]
  contents: CatalogContents
  install: { note: string; commands: string[] }
  repository_path: string
  document: { path: string; markdown: string } | null
}

export const REPO = 'https://github.com/elixpo/crumb.elixpo'
export const CONTRIBUTING_URL = `${REPO}/blob/main/CONTRIBUTING.md`
export const SKILL_REQUEST_LABEL = 'skill-request'
export const SKILL_ISSUES_URL = `${REPO}/issues?q=is%3Aissue+is%3Aopen+label%3A${SKILL_REQUEST_LABEL}`
export const NEW_SKILL_ISSUE_URL = `${REPO}/issues/new?template=skill.yml`

export const catalogEntries = (index.entries as CatalogEntry[])

export const SOURCE_LABEL: Record<CatalogSource, string> = {
  bundled: 'Built in',
  community: 'Community',
  marketplace: 'Marketplace',
}

export const TYPE_LABEL: Record<CatalogType, string> = { skill: 'Skill', plugin: 'Plugin' }

export function catalogEntry(type: CatalogType, slug: string) {
  return catalogEntries.find(entry => entry.type === type && entry.slug === slug)
}

/** The page for one entry: skills under /skills, plugins under /plugins. */
export function catalogHref(entry: Pick<CatalogEntry, 'type' | 'slug'>) {
  return `/${entry.type === 'skill' ? 'skills' : 'plugins'}/${entry.slug}`
}

/** The entry's folder in the repository on GitHub. */
export function catalogSourceUrl(entry: CatalogEntry) {
  const folder = entry.repository_path.replace(/\/SKILL\.md$/, '')
  return `${REPO}/tree/main/${folder}`
}

const CONTENT_LABELS: Array<[keyof CatalogContents, string, string]> = [
  ['skills', 'skill', 'skills'],
  ['commands', 'command', 'commands'],
  ['agents', 'agent', 'agents'],
  ['hooks', 'hook', 'hooks'],
  ['mcp_servers', 'MCP server', 'MCP servers'],
]

/** "1 skill", "2 MCP servers": only what the entry actually contains. */
export function contentsSummary(contents: CatalogContents) {
  return CONTENT_LABELS
    .filter(([key]) => contents[key] > 0)
    .map(([key, one, many]) => `${contents[key]} ${contents[key] === 1 ? one : many}`)
}

export function capabilityLabel(capability: string) {
  return capability.replace(/_/g, ' ')
}

/** What a listing card needs. Document bodies stay on the server. */
export type CatalogCard = Omit<CatalogEntry, 'document'> & { href: string; contentsSummary: string[] }

export function catalogCards(entries: CatalogEntry[] = catalogEntries): CatalogCard[] {
  return entries.map(({ document: _document, ...entry }) => ({
    ...entry,
    href: catalogHref(entry),
    contentsSummary: contentsSummary(entry.contents),
  }))
}
