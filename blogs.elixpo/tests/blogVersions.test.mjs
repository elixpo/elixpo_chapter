import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

import { sqliteD1 } from './support/d1.mjs';

register(new URL('./support/platformLoader.mjs', import.meta.url));

const { snapshotVersion, presentBlogVersion } = await import('../lib/blogVersions.js');
const { compressBlogContent } = await import('../lib/compress.js');

const SCHEMA = `
  CREATE TABLE blog_versions (
    id TEXT PRIMARY KEY,
    blog_id TEXT NOT NULL,
    content TEXT,
    label TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  );
  CREATE INDEX idx_blog_versions_blog ON blog_versions(blog_id, created_at DESC);
`;

function setupDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(SCHEMA);
  return { sqlite, db: sqliteD1(sqlite) };
}

function blocks(text) {
  return [{ type: 'paragraph', content: [{ type: 'text', text }] }];
}

test('snapshotVersion skips storing identical content to the latest snapshot', async (t) => {
  const { sqlite, db } = setupDb();
  let nowMs = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => nowMs);

  const contentA = compressBlogContent(blocks('alpha version'));
  const contentB = compressBlogContent(blocks('beta version'));

  await snapshotVersion(db, 'blog-1', contentA, { userId: 'u-1', label: 'autosave' });
  nowMs += 10_000;
  await snapshotVersion(db, 'blog-1', contentA, { userId: 'u-1', label: 'autosave' });

  let rows = sqlite.prepare('SELECT content FROM blog_versions WHERE blog_id = ? ORDER BY rowid ASC').all('blog-1');
  assert.equal(rows.length, 1);

  nowMs += 10_000;
  await snapshotVersion(db, 'blog-1', contentB, { userId: 'u-1', label: 'autosave' });
  nowMs += 10_000;
  await snapshotVersion(db, 'blog-1', contentA, { userId: 'u-1', label: 'autosave' });

  rows = sqlite.prepare('SELECT content FROM blog_versions WHERE blog_id = ? ORDER BY rowid ASC').all('blog-1');
  assert.deepEqual(rows.map((r) => r.content), [contentA, contentB, contentA]);
});

test('snapshotVersion skips snapshots newer than throttleSeconds', async (t) => {
  const { sqlite, db } = setupDb();
  let nowMs = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => nowMs);

  const c1 = compressBlogContent(blocks('first'));
  const c2 = compressBlogContent(blocks('second'));

  await snapshotVersion(db, 'blog-1', c1, { throttleSeconds: 300 });
  nowMs += 299_000;
  await snapshotVersion(db, 'blog-1', c2, { throttleSeconds: 300 });

  let count = sqlite.prepare('SELECT COUNT(*) AS count FROM blog_versions WHERE blog_id = ?').get('blog-1').count;
  assert.equal(count, 1);

  nowMs += 1_000; // exactly 300s after first snapshot
  await snapshotVersion(db, 'blog-1', c2, { throttleSeconds: 300 });

  const rows = sqlite.prepare('SELECT content FROM blog_versions WHERE blog_id = ? ORDER BY rowid ASC').all('blog-1');
  assert.deepEqual(rows.map((r) => r.content), [c1, c2]);
});

test('snapshotVersion trims the oldest snapshot when inserting the 31st', async (t) => {
  const { sqlite, db } = setupDb();
  let nowMs = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => nowMs);

  const otherContent = compressBlogContent(blocks('other blog'));
  await snapshotVersion(db, 'blog-other', otherContent);

  const contents = [];
  for (let i = 0; i < 31; i += 1) {
    nowMs += 1_000;
    const c = compressBlogContent(blocks(`revision ${i}`));
    contents.push(c);
    await snapshotVersion(db, 'blog-1', c);
  }

  const kept = sqlite.prepare('SELECT content FROM blog_versions WHERE blog_id = ? ORDER BY created_at ASC, rowid ASC').all('blog-1');
  assert.equal(kept.length, 30);
  assert.deepEqual(kept.map((r) => r.content), contents.slice(1));

  const otherCount = sqlite.prepare('SELECT COUNT(*) AS count FROM blog_versions WHERE blog_id = ?').get('blog-other').count;
  assert.equal(otherCount, 1);
});

test('snapshotVersion orders same-second snapshots by rowid DESC so the newest is kept', async (t) => {
  const { sqlite, db } = setupDb();
  const fixedNowMs = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => fixedNowMs);

  const first = compressBlogContent(blocks('same-second first'));
  const second = compressBlogContent(blocks('same-second second'));

  await snapshotVersion(db, 'blog-1', first);
  await snapshotVersion(db, 'blog-1', second);

  // Latest is `second`: repeating `second` is skipped, repeating `first` is stored.
  await snapshotVersion(db, 'blog-1', second);
  let rows = sqlite.prepare('SELECT content FROM blog_versions WHERE blog_id = ? ORDER BY rowid ASC').all('blog-1');
  assert.deepEqual(rows.map((r) => r.content), [first, second]);

  await snapshotVersion(db, 'blog-1', first);
  rows = sqlite.prepare('SELECT content FROM blog_versions WHERE blog_id = ? ORDER BY rowid ASC').all('blog-1');
  assert.deepEqual(rows.map((r) => r.content), [first, second, first]);

  // Trim in the same second: 31 total snapshots in the same second drop the earliest inserted.
  const allSameSecond = [first, second, first];
  for (let i = 3; i < 31; i += 1) {
    const c = compressBlogContent(blocks(`same-second-${i}`));
    allSameSecond.push(c);
    await snapshotVersion(db, 'blog-1', c);
  }

  const kept = sqlite.prepare('SELECT content FROM blog_versions WHERE blog_id = ? ORDER BY created_at ASC, rowid ASC').all('blog-1');
  assert.equal(kept.length, 30);
  assert.deepEqual(kept.map((r) => r.content), allSameSecond.slice(1));
});

test('snapshotVersion logs and never throws when the database fails', async (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => {
    warnings.push(args);
  });

  const brokenDb = {
    prepare() {
      throw new Error('D1_ERROR: disk full');
    },
  };

  await assert.doesNotReject(
    snapshotVersion(brokenDb, 'blog-1', compressBlogContent(blocks('hello'))),
  );
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][0], 'snapshotVersion failed:');
  assert.match(warnings[0][1], /D1_ERROR: disk full/);
});

test('presentBlogVersion defaults missing label, handles corrupt content, and respects includeContent', () => {
  const sampleBlocks = blocks('Hello world from version history');
  const compressed = compressBlogContent(sampleBlocks);

  const withoutContent = presentBlogVersion({
    id: 'v-1',
    label: null,
    created_at: 1_700_000_000,
    created_by: 'u-1',
    username: 'alice',
    display_name: 'Alice',
    content: compressed,
  });

  assert.equal(withoutContent.id, 'v-1');
  assert.equal(withoutContent.label, 'autosave');
  assert.equal(withoutContent.excerpt, 'Hello world from version history');
  assert.equal(withoutContent.word_count, 5);
  assert.equal('content' in withoutContent, false);

  const withContent = presentBlogVersion(
    {
      id: 'v-2',
      label: 'published',
      created_at: 1_700_000_010,
      content: compressed,
    },
    { includeContent: true },
  );

  assert.equal(withContent.label, 'published');
  assert.deepEqual(withContent.content, sampleBlocks);

  const corrupt = presentBlogVersion({
    id: 'v-3',
    created_at: 1_700_000_020,
    content: 'lz1:!!!corrupt-not-json!!!',
  });

  assert.equal(corrupt.label, 'autosave');
  assert.equal(corrupt.excerpt, '');
  assert.equal(corrupt.word_count, 0);
});
