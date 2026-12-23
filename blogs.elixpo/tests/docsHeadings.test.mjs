import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

import { renderDocsMarkdown } from '../src/lib/docsMarked.js';
import { slugifyHeading } from '../src/lib/extractHeadings.js';

const docsDir = new URL('../content/docs/', import.meta.url);

function htmlIds(html) {
  return [...html.matchAll(/<h[1-6] id="([^"]*)"/g)].map((m) => m[1]);
}

function assertListMatchesHtml({ html, headings }, label = 'page') {
  const ids = new Set(htmlIds(html));
  for (const h of headings) {
    assert.ok(ids.has(h.id), `${label}: list entry "${h.text}" -> #${h.id} has no heading in the HTML`);
  }
}

test('an & in a heading gives the same id in the list and the HTML', () => {
  const result = renderDocsMarkdown('## Configuration & Credentials\n\nText.\n');
  assert.deepEqual(result.headings, [
    { level: 2, text: 'Configuration & Credentials', id: 'configuration-credentials' },
  ]);
  assert.match(result.html, /<h2 id="configuration-credentials">Configuration &amp; Credentials<\/h2>/);
  assertListMatchesHtml(result);
});

test('heading-like lines inside fenced code blocks are not listed', () => {
  const md = ['## Setup', '', '```sh', '## install the CLI', 'npm i -g lixblogs', '```', '', '~~~md', '### Sample heading', '~~~', ''].join('\n');
  const result = renderDocsMarkdown(md);
  assert.deepEqual(result.headings.map((h) => h.id), ['setup']);
  assert.deepEqual(htmlIds(result.html), ['setup']);
  assert.match(result.html, /## install the CLI/);
});

test('duplicate headings get unique ids in both the list and the HTML', () => {
  const md = '## Setup\n\n### Setup\n\n## Setup\n\n## Setup 1\n';
  const result = renderDocsMarkdown(md);
  const listIds = result.headings.map((h) => h.id);
  assert.deepEqual(listIds, ['setup', 'setup-1', 'setup-2', 'setup-1-1']);
  assert.deepEqual(htmlIds(result.html), listIds);
  assert.equal(new Set(listIds).size, listIds.length);
});

test('non-ASCII headings get a stable, non-empty id', () => {
  const md = '## 日本語の設定\n\n## Café Über\n\n## 🚀\n\n## 🚀\n';
  const first = renderDocsMarkdown(md);
  const second = renderDocsMarkdown(md);
  const ids = first.headings.map((h) => h.id);
  assert.deepEqual(ids, ['日本語の設定', 'café-über', 'section', 'section-1']);
  assert.deepEqual(second.headings.map((h) => h.id), ids);
  for (const id of ids) assert.notEqual(id, '');
  assertListMatchesHtml(first);
});

test('inline markup is stripped from list text and ids', () => {
  const result = renderDocsMarkdown('### `created:` and `published:`\n\n## **Bold** <em>tag</em>\n');
  assert.deepEqual(result.headings, [
    { level: 3, text: 'created: and published:', id: 'created-and-published' },
    { level: 2, text: 'Bold tag', id: 'bold-tag' },
  ]);
  assertListMatchesHtml(result);
});

test('only h2 and h3 are listed, but every heading gets an id', () => {
  const result = renderDocsMarkdown('# Title\n\n## Two\n\n### Three\n\n#### Four\n');
  assert.deepEqual(result.headings.map((h) => h.level), [2, 3]);
  assert.deepEqual(htmlIds(result.html), ['title', 'two', 'three', 'four']);
});

test('slugifyHeading never returns an empty string', () => {
  assert.equal(slugifyHeading('Hello, World!'), 'hello-world');
  assert.equal(slugifyHeading('snake_case_name'), 'snake_case_name');
  assert.equal(slugifyHeading('---'), 'section');
  assert.equal(slugifyHeading(''), 'section');
});

test('every docs page: each "On this page" link has a matching heading id', async () => {
  const files = (await readdir(docsDir)).filter((f) => f.endsWith('.md'));
  assert.ok(files.length > 0, 'no docs pages found');
  for (const file of files) {
    const md = await readFile(new URL(file, docsDir), 'utf8');
    const result = renderDocsMarkdown(md);
    assertListMatchesHtml(result, file);
    const ids = htmlIds(result.html);
    assert.equal(new Set(ids).size, ids.length, `${file}: duplicate heading ids`);
  }
});

test('pr-blog-draft headings with & link to their own sections', async () => {
  const md = await readFile(new URL('pr-blog-draft.md', docsDir), 'utf8');
  const ids = renderDocsMarkdown(md).headings.map((h) => h.id);
  assert.ok(ids.includes('configuration-credentials'));
  assert.ok(ids.includes('security-secret-masking'));
});
