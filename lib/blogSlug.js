// Shared blog slug / tag / cover helpers used by the publish and draft routes.
// Kept in one place so the two endpoints can't drift out of sync.

// Normalise a tag list: dedupe, trim, lowercase, cap at 5.
// Non-array input is treated as empty (lenient — callers that need strict
// validation should use the exported normaliseTags in lib/api/v1/blogInput.js).
export function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags
    .filter((tag) => typeof tag === 'string')
    .map((tag) => tag.trim().toLowerCase())
    .filter(Boolean))].slice(0, 5);
}

// Accept http(s) cover URLs, reject anything else (including empty).
export function validCoverUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : '';
}

// Turn a title into a URL-safe slug, capped at 80 characters.
export function generateSlug(title) {
  if (!title) return '';
  return title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 80)
    .replace(/^-|-$/g, '');
}
