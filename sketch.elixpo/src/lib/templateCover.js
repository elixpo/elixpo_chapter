// Raster types only: covers are served from this origin, and an SVG data URL
// would execute script when opened directly.
export const COVER_DATA_URL = /^data:(image\/(?:png|jpe?g|webp|gif));base64,([a-z0-9+/=\s]+)$/i

/**
 * Covers are stored as `data:` URLs, which crawlers ignore in `og:image`.
 * Split the value so a route can serve the same bytes over HTTP instead.
 */
export function parseTemplateCover(value) {
  if (typeof value !== 'string') return null
  const match = COVER_DATA_URL.exec(value.trim())
  if (!match) return null
  return { contentType: match[1].toLowerCase(), base64: match[2].replace(/\s+/g, '') }
}
