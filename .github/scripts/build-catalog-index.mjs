// Builds the website's skill and plugin index from the repository.
//
// Sources:
// - crates/crumb-cli/src/bundled_skills.rs: which skills ship in Crumb, and
//   which of them are on by default;
// - skills/core/<id>/SKILL.md and skills/community/<id>/SKILL.md;
// - marketplace/catalog.json and the files under marketplace/packages/.
//
// Output: crumb.elixpo/lib/generated/catalog-index.json, committed so the
// site stays statically generated. Run with --check to fail when it is stale.
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

const root = path.resolve(import.meta.dirname, '../..')
const output = path.join(root, 'crumb.elixpo/lib/generated/catalog-index.json')
const checkOnly = process.argv.includes('--check')

// Catalog metadata has no categories yet, so the site groups entries here.
const CATEGORIES = {
  'codebase-map': 'Understanding code',
  'failure-autopsy': 'Debugging',
  'test-repair': 'Debugging',
  'safe-refactor': 'Writing code',
  'karpathy-guidelines': 'Writing code',
  'security-review': 'Review and quality',
  'code-review': 'Review and quality',
  'rust-quality': 'Review and quality',
  'performance-profile': 'Review and quality',
  'release-readiness': 'Releases and docs',
  'docs-maintainer': 'Releases and docs',
  'plan-execute': 'Planning',
  'web-research': 'Research',
  'github-workflow': 'GitHub',
  'skill-authoring': 'Crumb',
  'crumb-commands': 'Crumb',
  'crumb-support': 'Crumb',
  'workspace-mcp': 'Crumb',
  polli: 'Media',
  // Imported community skills (see skills/community/THIRD_PARTY.md).
  'verification-before-completion': 'Review and quality',
  'receiving-code-review': 'Review and quality',
  'security-threat-model': 'Review and quality',
  'gha-security-review': 'Review and quality',
  'github-actions-hardening': 'Review and quality',
  'accessibility-engineering': 'Review and quality',
  'webapp-testing': 'Review and quality',
  'test-driven-development': 'Writing code',
  'jupyter-notebook': 'Writing code',
  'mcp-builder': 'Writing code',
  'api-and-interface-design': 'Design and architecture',
  'deprecation-and-migration': 'Design and architecture',
  'adr-writing': 'Design and architecture',
  'domain-modeling': 'Design and architecture',
  'git-worktrees': 'Git',
  'finish-branch': 'Git',
  'gh-fix-ci': 'GitHub',
  'gh-address-comments': 'GitHub',
  'pr-writer': 'GitHub',
  'multi-stage-dockerfile': 'Operations',
  'observability-and-instrumentation': 'Operations',
  'github-actions-authoring': 'GitHub',
}

// Authors of skills that Crumb did not write. Crumb's own skills are "Elixpo".
const AUTHORS = {
  polli: 'Pollinations',
  'karpathy-guidelines': 'Community, after Andrej Karpathy',
  'verification-before-completion': 'Jesse Vincent (obra/superpowers)',
  'test-driven-development': 'Jesse Vincent (obra/superpowers)',
  'receiving-code-review': 'Jesse Vincent (obra/superpowers)',
  'git-worktrees': 'Jesse Vincent (obra/superpowers)',
  'finish-branch': 'Jesse Vincent (obra/superpowers)',
  'gh-fix-ci': 'OpenAI',
  'gh-address-comments': 'OpenAI',
  'security-threat-model': 'OpenAI',
  'jupyter-notebook': 'OpenAI',
  'mcp-builder': 'Anthropic',
  'webapp-testing': 'Anthropic',
  'accessibility-engineering': 'Addy Osmani',
  'api-and-interface-design': 'Addy Osmani',
  'deprecation-and-migration': 'Addy Osmani',
  'observability-and-instrumentation': 'Addy Osmani',
  'adr-writing': 'Addy Osmani',
  'gha-security-review': 'Sentry',
  'pr-writer': 'Sentry',
  'github-actions-hardening': 'GitHub (awesome-copilot)',
  'multi-stage-dockerfile': 'GitHub (awesome-copilot)',
  'domain-modeling': 'Matt Pocock',
  'github-actions-authoring': 'kally-xy (community contribution)',
}

function frontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!match) return { fields: {}, body: text }
  const fields = {}
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
    if (pair) fields[pair[1]] = pair[2].replace(/^(['"])(.*)\1$/, '$2').trim()
  }
  return { fields, body: text.slice(match[0].length) }
}

function emptyContents() {
  return { skills: 0, commands: 0, agents: 0, hooks: 0, mcp_servers: 0 }
}

async function bundledEntries() {
  const source = await readFile(path.join(root, 'crates/crumb-cli/src/bundled_skills.rs'), 'utf8')
  const defaults = new Set(
    [...(/DEFAULT_IDS: &\[&str\] = &\[([\s\S]*?)\];/.exec(source)?.[1] ?? '').matchAll(/"([^"]+)"/g)].map(match => match[1]),
  )
  const entries = []
  for (const match of source.matchAll(/\b(skill|community_skill)!\(\s*"([^"]+)",\s*"([^"]+)"/g)) {
    const [, macro, id, shortDescription] = match
    const community = macro === 'community_skill'
    const relative = `skills/${community ? 'community' : 'core'}/${id}/SKILL.md`
    const { fields, body } = frontMatter(await readFile(path.join(root, relative), 'utf8'))
    const onByDefault = defaults.has(id)
    entries.push({
      slug: id,
      id,
      name: fields.name || id,
      summary: shortDescription.charAt(0).toUpperCase() + shortDescription.slice(1) + '.',
      description: fields.description || shortDescription,
      author: AUTHORS[id] || 'Elixpo',
      license: fields.license || 'MIT',
      // Bundled skills follow Crumb's own version, so none is recorded here.
      version: null,
      source: community ? 'community' : 'bundled',
      type: 'skill',
      category: CATEGORIES[id] || 'General',
      capabilities: [],
      contents: { ...emptyContents(), skills: 1 },
      install: {
        note: onByDefault
          ? 'Ships with Crumb and is on by default.'
          : 'Ships with Crumb. Turn it on to use it.',
        commands: onByDefault ? [`@skill:${id} <your request>`] : [`crumb skill enable ${id}`, `@skill:${id} <your request>`],
      },
      repository_path: relative,
      document: { path: 'SKILL.md', markdown: body.trim() },
    })
  }
  return entries
}

async function marketplaceEntries() {
  const catalog = JSON.parse(await readFile(path.join(root, 'marketplace/catalog.json'), 'utf8'))
  const publishers = new Map(catalog.publishers.map(publisher => [publisher.id, publisher.display_name]))
  const entries = []
  for (const release of catalog.packages) {
    const directory = release.source.replace(/^\.\/packages\//, '')
    if (!directory || directory.includes('..') || directory.includes('\\')) {
      throw new Error(`unsafe marketplace source for ${release.id}`)
    }
    const skills = release.skills ?? []
    const servers = release.mcp_servers ?? []
    const documentPath = skills[0]?.path
      ?? release.artifacts.find(artifact => /(^|\/)README\.md$/i.test(artifact.path))?.path
      ?? null
    const document = documentPath
      ? frontMatter(await readFile(path.join(root, 'marketplace/packages', directory, documentPath), 'utf8')).body.trim()
      : ''
    const name = release.id.split('/')[1]
    const isSkill = skills.length > 0
    const commands = isSkill
      ? [`crumb skill install ${release.id}`, ...skills.map(skill => `crumb skill enable ${skill.id}`)]
      : [`/marketplace install ${release.id}`, ...servers.map(server => `/plugins enable ${server.id}`)]
    entries.push({
      slug: release.id.replace('/', '-'),
      id: release.id,
      name: release.display_name,
      summary: release.description,
      description: release.description,
      author: publishers.get(release.publisher) || release.publisher,
      license: release.license,
      version: release.version,
      source: 'marketplace',
      type: isSkill ? 'skill' : 'plugin',
      category: CATEGORIES[name] || 'General',
      capabilities: release.capabilities ?? [],
      contents: { ...emptyContents(), skills: skills.length, mcp_servers: servers.length },
      install: {
        note: isSkill
          ? 'Installs turned off. Turn it on after reading it.'
          : 'Run inside Crumb. Installs turned off; the server only starts once you enable it.',
        commands,
      },
      repository_path: `marketplace/packages/${directory}`,
      document: documentPath ? { path: path.posix.basename(documentPath), markdown: document } : null,
    })
  }
  return entries
}

const entries = [...await bundledEntries(), ...await marketplaceEntries()]
const slugs = new Set()
for (const entry of entries) {
  if (slugs.has(entry.slug)) throw new Error(`duplicate catalog slug ${entry.slug}`)
  slugs.add(entry.slug)
}
entries.sort((left, right) => left.name.localeCompare(right.name))
const contents = `${JSON.stringify({ schema_version: 1, entries }, null, 2)}\n`

if (checkOnly) {
  const actual = await readFile(output, 'utf8').catch(() => null)
  if (actual !== contents) throw new Error('crumb.elixpo/lib/generated/catalog-index.json is stale; run build-catalog-index.mjs')
} else {
  await mkdir(path.dirname(output), { recursive: true })
  await writeFile(output, contents)
}
