import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import test from 'node:test';

const modalFile = new URL('../src/components/FollowListModal.jsx', import.meta.url);
const coverUploadModalFile = new URL('../src/components/Editor/CoverUploadModal.jsx', import.meta.url);

test('FollowListModal exposes dialog semantics, labelled heading, accessible close button, and labelled search', async () => {
  const source = await readFile(modalFile, 'utf8');

  assert.match(source, /useId\(/);
  assert.match(source, /role="dialog"/);
  assert.match(source, /aria-modal="true"/);
  assert.match(source, /aria-labelledby=\{headingId\}/);
  assert.match(source, /<h3 id=\{headingId\}/);

  assert.match(source, /aria-label=\{`Close \$\{title\.toLowerCase\(\)\}`\}/);
  assert.match(source, /aria-label=\{`Search \$\{title\.toLowerCase\(\)\}`\}/);

  const svgMatches = source.match(/<svg\b[^>]*>/g) || [];
  assert.equal(svgMatches.length, 2);
  for (const svgTag of svgMatches) {
    assert.match(svgTag, /aria-hidden="true"/);
  }
});

test('FollowListModal handles Escape and restores focus to the trigger element on close', async () => {
  const source = await readFile(modalFile, 'utf8');

  assert.match(source, /const previousFocus = document\.activeElement;/);
  assert.match(source, /searchInputRef\.current\?\.focus\(\);/);
  assert.match(source, /if \(e\.key === 'Escape'\)/);
  assert.match(source, /document\.addEventListener\('keydown', handleKeyDown\);/);
  assert.match(source, /document\.removeEventListener\('keydown', handleKeyDown\);/);
  assert.match(source, /previousFocus\.focus\(\);/);
});

test('unused CoverUploadModal.jsx is deleted', async () => {
  await assert.rejects(access(coverUploadModalFile), { code: 'ENOENT' });
});
