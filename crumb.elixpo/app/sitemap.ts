import type { MetadataRoute } from 'next'
import { catalogEntries, catalogHref } from '@/lib/catalog'
import { DOCS_PAGES } from '@/lib/docs-nav'

export default function sitemap(): MetadataRoute.Sitemap {
  const routes = [
    { path: '', frequency: 'weekly' as const, priority: 1 },
    { path: '/features', frequency: 'weekly' as const, priority: 0.9 },
    { path: '/skills', frequency: 'weekly' as const, priority: 0.9 },
    { path: '/plugins', frequency: 'weekly' as const, priority: 0.9 },
    { path: '/connect', frequency: 'monthly' as const, priority: 0.8 },
    { path: '/contribute', frequency: 'monthly' as const, priority: 0.8 },
    { path: '/about', frequency: 'monthly' as const, priority: 0.7 },
    { path: '/privacy', frequency: 'yearly' as const, priority: 0.4 },
    { path: '/terms', frequency: 'yearly' as const, priority: 0.4 },
    ...catalogEntries.map(entry => ({ path: catalogHref(entry), frequency: 'weekly' as const, priority: 0.6 })),
    ...DOCS_PAGES.map(page => ({ path: page.href, frequency: 'weekly' as const, priority: page.href === '/docs' ? 0.9 : 0.7 })),
  ]
  return routes.map(route => ({ url: `https://crumb.elixpo.com${route.path}`, changeFrequency: route.frequency, priority: route.priority }))
}
