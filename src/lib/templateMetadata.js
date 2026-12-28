import { getCloudflareBindings } from '@/lib/cloudflare'
import { parseTemplateCover } from '@/lib/templateCover'
import { safeTemplateJson } from '@/lib/workspaceTemplates'

const SELECT_PUBLISHED_TEMPLATE = `SELECT slug, title, description, tags_json, cover_data_url
  FROM workspace_templates WHERE slug = ? AND status = 'published'`

/**
 * Read a published template straight from D1, the same way
 * `src/app/api/templates/[slug]/route.js` does. Used by server metadata so the
 * page never has to call its own API over HTTP.
 */
export async function loadPublishedTemplate(slug) {
  if (typeof slug !== 'string' || slug.length === 0) return null
  try {
    const { DB } = getCloudflareBindings()
    if (!DB) return null
    const row = await DB.prepare(SELECT_PUBLISHED_TEMPLATE).bind(slug).first()
    if (!row) return null
    return {
      slug: row.slug,
      title: row.title,
      description: row.description || '',
      tags: safeTemplateJson(row.tags_json),
      cover: parseTemplateCover(row.cover_data_url),
    }
  } catch (error) {
    console.error('[templates] metadata load failed:', error)
    return null
  }
}
