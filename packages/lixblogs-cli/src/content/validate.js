const MAX_CONTENT_BYTES = 1_500_000;
const BLOG_LICENSES = new Set([
  'all-rights-reserved',
  'cc-by-4.0',
  'cc-by-sa-4.0',
  'cc-by-nc-4.0',
  'cc0-1.0',
]);

export function countWords(blocks) {
  const parts = [];
  // Inline runs of one block are joined without spaces: a word split across
  // styles ("Hel" + bold "lo") is one word. Link labels live in `content`.
  const inline = (nodes) => {
    if (!Array.isArray(nodes)) return '';
    let out = '';
    for (const node of nodes) {
      if (typeof node === 'string') out += node;
      else if (node && typeof node === 'object') {
        if (typeof node.text === 'string') out += node.text;
        else out += inline(node.content);
      }
    }
    return out;
  };
  // Tables store { type: 'tableContent', rows: [{ cells }] } instead of an
  // inline array. A cell is { type: 'tableCell', content } in BlockNote 0.47
  // and a bare inline array in older posts.
  const tableText = (content) => (content.rows || [])
    .flatMap((row) => row?.cells || [])
    .map((cell) => inline(Array.isArray(cell) ? cell : cell?.content));
  const walk = (items) => {
    if (!Array.isArray(items)) return;
    for (const block of items) {
      const content = block?.content;
      if (content?.type === 'tableContent') parts.push(...tableText(content));
      else parts.push(inline(content));
      walk(block?.children);
    }
  };
  walk(blocks);
  const trimmed = parts.join(' ').trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

export function validateBlogInput(input, { publishing = false } = {}) {
  if (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 300)) {
    throw new Error('Title must be 300 characters or fewer.');
  }
  if (input.subtitle !== undefined && (typeof input.subtitle !== 'string' || input.subtitle.length > 500)) {
    throw new Error('Subtitle must be 500 characters or fewer.');
  }
  if (input.tags !== undefined && (!Array.isArray(input.tags) || input.tags.length > 5)) {
    throw new Error('Use at most five tags.');
  }
  if (input.coverUrl && !/^https:\/\//i.test(input.coverUrl)) {
    throw new Error('Cover URLs must use HTTPS.');
  }
  if (input.license !== undefined && input.license !== null) {
    if (typeof input.license !== 'string' || !BLOG_LICENSES.has(input.license)) {
      throw new Error(`--license must be one of: ${[...BLOG_LICENSES].join(', ')}.`);
    }
  }
  if (input.coverPosition !== undefined && input.coverPosition !== null) {
    const x = input.coverPosition?.x;
    const y = input.coverPosition?.y;
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 100 || y < 0 || y > 100) {
      throw new Error('--cover-x and --cover-y must be numbers between 0 and 100.');
    }
  }
  if (input.coverZoom !== undefined && input.coverZoom !== null) {
    if (typeof input.coverZoom !== 'number' || !Number.isFinite(input.coverZoom) || input.coverZoom < 0.5 || input.coverZoom > 4) {
      throw new Error('--cover-zoom must be a number between 0.5 and 4.');
    }
  }
  if (input.publishedAs && input.publishedAs !== 'personal' && !/^org:[^:]+$/.test(input.publishedAs)) {
    throw new Error('Publication must be personal or org:<id>.');
  }
  if (input.content !== undefined) {
    if (!Array.isArray(input.content)) throw new Error('Blog content must be a block array.');
    if (Buffer.byteLength(JSON.stringify(input.content), 'utf8') > MAX_CONTENT_BYTES) {
      throw new Error('Blog content exceeds the 1.5 MB limit.');
    }
  }
  if (publishing) {
    if (!input.title?.trim()) throw new Error('A title is required before publishing.');
    if (countWords(input.content) < 20) throw new Error('A post needs at least 20 words before publishing.');
  }
  return input;
}
