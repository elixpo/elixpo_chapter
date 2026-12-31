import { notFound } from 'next/navigation'
import { CatalogDetail } from '@/app/components/CatalogDetail'
import { catalogEntries, catalogEntry } from '@/lib/catalog'
import { pageMetadata } from '@/lib/seo'

export const dynamicParams = false

export function generateStaticParams() {
  return catalogEntries.filter(entry => entry.type === 'skill').map(entry => ({ slug: entry.slug }))
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const entry = catalogEntry('skill', slug)
  if (!entry) return {}
  return pageMetadata({ title: `${entry.name} skill`, description: entry.summary, path: `/skills/${entry.slug}`, keywords: [entry.id, entry.category, 'Crumb skill', 'SKILL.md'] })
}

export default async function SkillPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const entry = catalogEntry('skill', slug)
  if (!entry) notFound()
  return <CatalogDetail entry={entry} />
}
