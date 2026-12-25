import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const joinedToast = new URL('../src/components/JoinedToast.jsx', import.meta.url);

test('JoinedToast renders an always-present live region and hides decorative icon', async () => {
  const source = await readFile(joinedToast, 'utf8');

  assert.doesNotMatch(source, /if\s*\(!msg\)\s*return\s+null/);
  assert.match(source, /role="status"/);
  assert.match(source, /aria-live="polite"/);
  assert.match(source, /<ion-icon[^>]*aria-hidden="true"/);
});
