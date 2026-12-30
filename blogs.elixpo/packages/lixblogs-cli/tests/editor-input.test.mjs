import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveMarkdownInput } from '../src/commands/blog/input.js';

test('--editor passes a spaced temporary path as one argument', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'editor test '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const helper = path.join(root, 'editor.cjs');
  await writeFile(helper, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    assert.equal(process.argv.length, 4);
    assert.equal(process.argv[2], '--wait');
    assert.equal(fs.readFileSync(process.argv[3], 'utf8'), 'draft');
    fs.writeFileSync(process.argv[3], '# Revised');
  `);
  const previous = { ...process.env };
  try {
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = root;
    process.env.EDITOR = `"${process.execPath}" "${helper}" --wait`;
    const result = await resolveMarkdownInput({ editor: true }, { initial: 'draft' });
    assert.equal(result.markdown, '# Revised');
    assert.equal(result.blocks[0].type, 'heading');
    assert.deepEqual(await readdir(root), ['editor.cjs']);
  } finally {
    for (const key of ['TMPDIR', 'TEMP', 'TMP', 'EDITOR']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});
