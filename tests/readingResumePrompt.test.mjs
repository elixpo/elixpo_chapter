import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const promptComponent = new URL('../src/components/ReadingResumePrompt.jsx', import.meta.url);

test('continue-reading prompt respects reduced motion when it scrolls', async () => {
  const source = await readFile(promptComponent, 'utf8');

  assert.match(
    source,
    /matchMedia\('\(prefers-reduced-motion: reduce\)'\)\.matches\s*\?\s*'auto'\s*:\s*'smooth'/,
  );
  assert.doesNotMatch(source, /behavior:\s*'smooth'/);

  const scrollCalls = source.match(/window\.scrollTo\(/g) || [];
  assert.equal(scrollCalls.length, 2, 'Continue and Start over both scroll');
  assert.equal(
    (source.match(/behavior:\s*scrollBehavior\(\)/g) || []).length,
    2,
    'both scroll calls use the reduced-motion-aware behavior',
  );
});

test('continue-reading prompt hides its decorative book icon from screen readers', async () => {
  const source = await readFile(promptComponent, 'utf8');

  assert.match(source, /<ion-icon name="book-outline" aria-hidden="true"/);
});
