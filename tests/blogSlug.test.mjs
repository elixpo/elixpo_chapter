import test from 'node:test';
import assert from 'node:assert/strict';
import { generateSlug, normalizeTags, validCoverUrl } from '../lib/blogSlug.js';
import { slugify } from '../lib/api/v1/blogInput.js';

test('normalizeTags dedupes, trims, lowercases and caps at 5', () => {
  assert.deepEqual(normalizeTags([' Tech ', 'tech', 'Web']), ['tech', 'web']);
  assert.deepEqual(normalizeTags([' a ', ' A ', 'b', 'c', 'd', 'e', 'f']), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(normalizeTags(['', '   ', null, 42, 'ok']), ['ok']);
  assert.deepEqual(normalizeTags('not an array'), []);
  assert.deepEqual(normalizeTags(null), []);
  assert.deepEqual(normalizeTags(undefined), []);
});

test('validCoverUrl accepts http(s) and rejects everything else', () => {
  assert.equal(validCoverUrl('https://example.com/cover.png'), 'https://example.com/cover.png');
  assert.equal(validCoverUrl('http://example.com/cover.png'), 'http://example.com/cover.png');
  assert.equal(validCoverUrl('HTTP://example.com/cover.png'), 'HTTP://example.com/cover.png');
  assert.equal(validCoverUrl('javascript:alert(1)'), '');
  assert.equal(validCoverUrl('data:image/png;base64,abc'), '');
  assert.equal(validCoverUrl('/relative.png'), '');
  assert.equal(validCoverUrl(''), '');
  assert.equal(validCoverUrl(null), '');
  assert.equal(validCoverUrl(123), '');
});

test('generateSlug keeps the base letter of accented Latin characters', () => {
  assert.equal(generateSlug('Café crème brûlée'), 'cafe-creme-brulee');
  assert.equal(generateSlug('naïve résumé'), 'naive-resume');
  assert.equal(generateSlug('Über alles'), 'uber-alles');
  assert.equal(slugify('Café crème brûlée'), 'cafe-creme-brulee');
  assert.equal(slugify('naïve résumé'), 'naive-resume');
});

test('generateSlug collapses whitespace and hyphens', () => {
  assert.equal(generateSlug(' A Better CLI! '), 'a-better-cli');
  assert.equal(generateSlug('one   two\tthree'), 'one-two-three');
  assert.equal(generateSlug('one---two'), 'one-two');
  assert.equal(generateSlug('one - two'), 'one-two');
  assert.equal(generateSlug('--leading and trailing--'), 'leading-and-trailing');
  assert.equal(slugify(' A Better CLI! '), 'a-better-cli');
  assert.equal(slugify('one---two'), 'one-two');
});

test('generateSlug keeps a title with no Latin letters empty for the random fallback', () => {
  assert.equal(generateSlug('नमस्ते दुनिया'), '');
  assert.equal(generateSlug(''), '');
  assert.equal(generateSlug('   '), '');
  assert.equal(generateSlug('!!!'), '');
  assert.equal(slugify('नमस्ते दुनिया'), '');
});

test('generateSlug caps the slug at 80 characters without a trailing hyphen', () => {
  const long = generateSlug('word '.repeat(40));
  assert.equal(long.length <= 80, true);
  assert.equal(long.endsWith('-'), false);
  assert.equal(long.startsWith('word-word'), true);

  const longAccents = generateSlug('é'.repeat(100));
  assert.equal(longAccents, 'e'.repeat(80));
});
