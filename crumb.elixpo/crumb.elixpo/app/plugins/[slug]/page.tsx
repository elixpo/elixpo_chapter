import { notFound } from 'next/navigation'
import { CatalogDetail } from '@/app/components/CatalogDetail'
import { catalogEntries, catalogEntry } from '@/lib/catalog'
import { pageMetadata } from '@/lib/seo'

export const dynamicParams = false

export function generateStaticParams() {
  return catalogEntries.filter(entry => entry.type === 'plugin').map(entry => ({ slug: entry.slug }))
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const entry = catalogEntry('plugin', slug)
  if (!entry) return {}
  return pageMetadata({ title: `${entry.name} plugin`, description: entry.summary, path: `/plugins/${entry.slug}`, keywords: [entry.id, entry.category, 'Crumb plugin', 'MCP'] })
}

export default async function PluginPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const entry = catalogEntry('plugin', slug)
  if (!entry) notFound()
  return <CatalogDetail entry={entry} />
}
