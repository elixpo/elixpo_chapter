const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? entity;
  });
}

// The text a reader sees for a heading, from the HTML marked renders for it.
export function headingPlainText(inlineHtml) {
  return decodeEntities(inlineHtml.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

// Letters and digits of any script survive; a heading with neither
// (emoji or punctuation only) falls back to "section".
export function slugifyHeading(text) {
  const slug = text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_]+/gu, '-')
    .replace(/(^-+|-+$)/g, '');
  return slug || 'section';
}

// Returns a slug not yet in `used` and records it: setup, setup-1, setup-2, ...
export function uniqueHeadingId(base, used) {
  let id = base;
  for (let n = 1; used.has(id); n += 1) id = `${base}-${n}`;
  used.add(id);
  return id;
}
