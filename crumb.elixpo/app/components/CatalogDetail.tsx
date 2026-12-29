import Link from 'next/link'
import { CommandLine } from '@/app/components/CopyButton'
import { Markdown } from '@/app/components/Markdown'
import { SiteFooter } from '@/app/components/SiteFooter'
import { SiteHeader } from '@/app/components/SiteHeader'
import {
  REPO,
  SOURCE_LABEL,
  TYPE_LABEL,
  capabilityLabel,
  catalogSourceUrl,
  contentsSummary,
  type CatalogEntry,
} from '@/lib/catalog'

/** One skill or plugin: its facts, how to install it, and its SKILL.md or README. */
export function CatalogDetail({ entry }: { entry: CatalogEntry }) {
  const listHref = entry.type === 'skill' ? '/skills' : '/plugins'
  const sourceUrl = catalogSourceUrl(entry)
  const documentBase = `${REPO}/blob/main/${entry.repository_path.replace(/\/SKILL\.md$/, '')}/`
  const contents = contentsSummary(entry.contents)
  return <><SiteHeader /><main className="story-page catalog-detail">
    <div className="container story-body">
      <nav className="catalog-breadcrumb" aria-label="Breadcrumb">
        <Link href={listHref}>{entry.type === 'skill' ? 'Skills' : 'Plugins'}</Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{entry.name}</span>
      </nav>

      <header className="catalog-detail-head">
        <p className="eyebrow">{SOURCE_LABEL[entry.source]} {TYPE_LABEL[entry.type].toLowerCase()} · {entry.category}</p>
        <h1>{entry.name}</h1>
        <p className="catalog-detail-lede">{entry.description}</p>
      </header>

      <div className="catalog-detail-grid">
        <aside className="card catalog-detail-facts" aria-label="Details">
          <dl className="catalog-facts">
            <div><dt>ID</dt><dd><code>{entry.id}</code></dd></div>
            <div><dt>Version</dt><dd>{entry.version ?? 'Follows your Crumb version'}</dd></div>
            <div><dt>Author</dt><dd>{entry.author}</dd></div>
            <div><dt>Licence</dt><dd>{entry.license}</dd></div>
            <div><dt>Contains</dt><dd>{contents.join(', ') || 'Nothing listed'}</dd></div>
            {entry.capabilities.length > 0 && <div><dt>Asks for</dt><dd>{entry.capabilities.map(capabilityLabel).join(', ')}</dd></div>}
          </dl>
          <a className="button button-secondary button-small" href={sourceUrl} target="_blank" rel="noreferrer">View source on GitHub</a>
        </aside>

        <section className="catalog-install" aria-labelledby="install">
          <h2 id="install">Install and use</h2>
          <p>{entry.install.note}</p>
          {entry.install.commands.map(command => <CommandLine key={command} command={command} prompt={command.startsWith('/') || command.startsWith('@') ? '›' : '$'} />)}
          <p className="catalog-install-hint">Lines starting with <code>$</code> run in your shell. Lines starting with <code>›</code> are typed inside Crumb. A skill never grants a permission: every action it suggests still asks you first.</p>
        </section>
      </div>

      {entry.document && entry.document.markdown
        ? <section className="catalog-document" aria-labelledby="document">
            <h2 id="document"><code>{entry.document.path}</code></h2>
            <p className="catalog-install-hint">{entry.type === 'skill' ? 'The instructions the agent follows when this skill is used. Its front matter is shown as the details above.' : 'The package README.'}</p>
            <div className="card catalog-document-body"><Markdown source={entry.document.markdown} linkBase={documentBase} headingOffset={2} /></div>
          </section>
        : <p className="catalog-install-hint">This entry has no README yet.</p>}

      <section className="story-section help-band">
        <div>
          <h2>Want a skill that is not here?</h2>
          <p>Write one in Markdown and send it as a pull request, or describe the job and we will help turn it into a skill.</p>
        </div>
        <div className="button-row">
          <Link className="button" href="/docs/write-a-skill">Write a skill</Link>
          <Link className="button button-secondary" href={listHref}>Back to all {entry.type === 'skill' ? 'skills' : 'plugins'}</Link>
        </div>
      </section>
    </div>
  </main><SiteFooter /></>
}
