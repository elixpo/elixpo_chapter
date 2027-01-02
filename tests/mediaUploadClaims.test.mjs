import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { sqliteD1 } from './support/d1.mjs';

register(new URL('./support/platformLoader.mjs', import.meta.url));
register(new URL('./support/uploadLoader.mjs', import.meta.url));
const { POST, GET } = await import('../app/api/media/upload/route.js');
const url = 'https://blogs.elixpo.com/api/media/upload';
const post = () => POST(new Request(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ data: 'AQID', mimeType: 'image/webp', type: 'image', uploadId: 'job' }),
}));
const poll = () => GET(new Request(url + '?uploadId=job'));
const result = { public_id: 'unsorted/job', bytes: 3, secure_url: 'https://cdn.test/job' };

function setup(t, upload) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, tier TEXT, storage_used_bytes INTEGER);
    INSERT INTO users VALUES ('alice', 'free', 0);
    CREATE TABLE media_uploads (
      id TEXT PRIMARY KEY, user_id TEXT, blog_id TEXT, cloudinary_public_id TEXT UNIQUE,
      size_bytes INTEGER, media_type TEXT, created_at INTEGER, storage_provider TEXT,
      storage_cloud_name TEXT, secure_url TEXT
    );
  `);
  sql.exec(readFileSync(new URL('../migrations/0061_media_upload_claims.sql', import.meta.url), 'utf8'));
  globalThis.uploadFixture = { db: sqliteD1(sql), upload, userId: 'alice' };
  t.after(() => {
    delete globalThis.uploadFixture;
    sql.close();
  });
  return sql;
}

test('overlapping requests upload once, then replay only for the owner', async (t) => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let calls = 0;
  const sql = setup(t, async () => {
    if (++calls === 1) {
      entered.resolve();
      await gate.promise;
    }
    return result;
  });
  const first = post();
  await Promise.race([entered.promise, first]);
  const duplicate = await post();
  gate.resolve();
  assert.equal(duplicate.status, 202);
  assert.equal((await first).status, 200);
  assert.equal((await (await poll()).json()).url, result.secure_url);
  assert.equal((await (await post()).json()).idempotent, true);
  assert.equal(sql.prepare('SELECT storage_used_bytes FROM users').get().storage_used_bytes, 3);
  globalThis.uploadFixture.userId = 'bob';
  assert.equal((await poll()).status, 202);
  assert.equal((await post()).status, 202);
  assert.equal(calls, 1);
});

test('an expired worker cannot overwrite the new result', async (t) => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let calls = 0;
  const sql = setup(t, async () => {
    if (++calls === 1) {
      entered.resolve();
      await gate.promise;
      return { ...result, secure_url: 'https://cdn.test/stale' };
    }
    return result;
  });
  const stale = post();
  await Promise.race([entered.promise, stale]);
  sql.exec('UPDATE media_upload_claims SET expires_at = 0');
  assert.equal((await post()).status, 200);
  gate.resolve();
  assert.equal((await stale).status, 202);
  assert.equal((await (await poll()).json()).url, result.secure_url);
});

test('provider and tracking failures release claims without false success', async (t) => {
  let calls = 0;
  const sql = setup(t, async () => {
    if (++calls === 1) throw new Error('offline');
    return result;
  });
  assert.equal((await post()).status, 502);
  sql.exec("CREATE TRIGGER fail BEFORE INSERT ON media_uploads BEGIN SELECT RAISE(FAIL, 'offline'); END");
  assert.equal((await post()).status, 503);
  sql.exec('DROP TRIGGER fail');
  assert.equal((await post()).status, 200);
});
