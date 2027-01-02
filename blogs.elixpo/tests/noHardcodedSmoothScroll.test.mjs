import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const srcDir = fileURLToPath(new URL('../src', import.meta.url));
const smoothPattern = /behavior:\s*['"]smooth['"]/;

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else yield full;
  }
}

test('no hard-coded smooth scroll behavior remains in src/', async () => {
  const offenders = [];
  for await (const file of walk(srcDir)) {
    if (!/\.(jsx?|tsx?)$/.test(file)) continue;
    const source = await readFile(file, 'utf8');
    if (smoothPattern.test(source)) offenders.push(file.slice(srcDir.length + 1));
  }
  assert.equal(
    offenders.length,
    0,
    `Found hard-coded behavior: 'smooth' in:\n  ${offenders.join('\n  ')}`,
  );
});
