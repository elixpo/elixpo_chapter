import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const promptComponent = new URL('../src/components/ReadingResumePrompt.jsx', import.meta.url);
const scrollHelper = new URL('../src/lib/scrollBehavior.js', import.meta.url);

test('continue-reading prompt respects reduced motion when it scrolls', async () => {
  const [promptSource, helperSource] = await Promise.all([
    readFile(promptComponent, 'utf8'),
    readFile(scrollHelper, 'utf8'),
  ]);

  // The reduced-motion decision lives in the shared helper (moved out of the component).
  assert.match(
    helperSource,
    /matchMedia\('\(prefers-reduced-motion: reduce\)'\)\.matches\s*\?\s*'instant'\s*:\s*'smooth'/,
  );

  // The prompt uses the shared helper and never hard-codes 'smooth'.
  assert.doesNotMatch(promptSource, /behavior:\s*'smooth'/);

  const scrollCalls = promptSource.match(/window\.scrollTo\(/g) || [];
  assert.equal(scrollCalls.length, 2, 'Continue and Start over both scroll');
  assert.equal(
    (promptSource.match(/behavior:\s*scrollBehavior\(\)/g) || []).length,
    2,
    'both scroll calls use the reduced-motion-aware behavior',
  );
});

test('continue-reading prompt hides its decorative book icon from screen readers', async () => {
  const source = await readFile(promptComponent, 'utf8');
  assert.match(source, /<ion-icon name="book-outline" aria-hidden="true"/);
});
