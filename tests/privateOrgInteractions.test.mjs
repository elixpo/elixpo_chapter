import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import test from 'node:test';

import { memoryKV, sqliteD1, useRequestContext } from './support/d1.mjs';

register(new URL('./support/platformLoader.mjs', import.meta.url));

const { signSession } = await import('../lib/auth.js');

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {}
const skip = !DatabaseSync && 'node:sqlite is not available on this runtime';

const COOKIES = Symbol.for('lixblogs.test.cookies');
const SITE = 'https://blogs.elixpo.com';
const NOW = Math.floor(Date.now() / 1000);

function applyMigrations(sqlite) {
  sqlite.exec('PRAGMA foreign_keys = ON;');
  const dir = path.join(process.cwd(), 'migrations');
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'));
  }
}

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  applyMigrations(sqlite);
  sqlite.exec(`
    INSERT INTO users (id, email, username, display_name) VALUES
      ('u-author', 'author@example.com', 'author', 'Author'),
      ('u-reader', 'reader@example.com', 'reader', 'Reader'),
      ('u-org-member', 'orgmember@example.com', 'orgmember', 'Org Member');

    INSERT INTO namespaces (name, owner_type, owner_id) VALUES
      ('author', 'user', 'u-author'),
      ('reader', 'user', 'u-reader'),
      ('orgmember', 'user', 'u-org-member');

    INSERT INTO orgs (id, slug, name, owner_id, visibility) VALUES
      ('org-priv', 'secret-team', 'Secret Team', 'u-author', 'private');

    INSERT INTO org_members (org_id, user_id, role) VALUES
      ('org-priv', 'u-org-member', 'read');

    INSERT INTO blogs
      (id, slug, title, content, author_id, published_as, status, allow_comments, secret, created_at, updated_at, published_at)
    VALUES
      ('b-open', 'open-post', 'Open Post', '[]', 'u-author', 'personal', 'published', 1, 0, ${NOW}, ${NOW}, ${NOW}),
      ('b-priv', 'private-post', 'Private Org Post', '[]', 'u-author', 'org:org-priv', 'published', 1, 0, ${NOW}, ${NOW}, ${NOW});

    INSERT INTO comments (id, blog_id, user_id, parent_id, content, created_at, updated_at) VALUES
      ('c-open', 'b-open', 'u-reader', NULL, 'Open comment', ${NOW}, ${NOW}),
      ('c-priv', 'b-priv', 'u-author', NULL, 'Internal private org comment', ${NOW}, ${NOW});
  `);
  const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
  return { sqlite, context };
}

async function withSession(userId, callback) {
  process.env.SESSION_SECRET = 'private-org-interactions-test-secret';
  const cookie = await signSession({ userId, sessionExpiresAt: Date.now() + 3600_000 });
  const previous = globalThis[COOKIES];
  globalThis[COOKIES] = new Map([['lixblogs_session', { value: cookie }]]);
  try {
    return await callback();
  } finally {
    if (previous === undefined) delete globalThis[COOKIES];
    else globalThis[COOKIES] = previous;
    delete process.env.SESSION_SECRET;
  }
}

const params = (slugid) => ({ params: Promise.resolve({ slugid }) });
const request = (url, init) => new Request(`${SITE}${url}`, init);
const postJson = (url, body) => request(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

test('private-org posts stay hidden from comments and interaction routes', { skip }, async () => {
  const { sqlite, context } = setup();
  try {
    const { GET: commentsGET, POST: commentsPOST } = await import('../app/api/blogs/[slugid]/comments/route.js');
    const { POST: likePOST } = await import('../app/api/blogs/[slugid]/like/route.js');

    const anon = await commentsGET(request('/api/blogs/b-priv/comments'), params('b-priv'));
    assert.equal(anon.status, 404);

    await withSession('u-reader', async () => {
      const read = await commentsGET(request('/api/blogs/b-priv/comments'), params('b-priv'));
      assert.equal(read.status, 404);
      assert.doesNotMatch(await read.text(), /Internal private org comment/);

      const write = await commentsPOST(postJson('/api/blogs/b-priv/comments', { content: 'hi' }), params('b-priv'));
      assert.equal(write.status, 404);
      assert.deepEqual(await write.json(), { error: 'Blog not found' });

      const like = await likePOST(postJson('/api/blogs/b-priv/like', {}), params('b-priv'));
      assert.equal(like.status, 404);

      const open = await commentsGET(request('/api/blogs/b-open/comments'), params('b-open'));
      assert.equal(open.status, 200);
      assert.equal((await open.json()).comments.length, 1);
    });

    for (const userId of ['u-author', 'u-org-member']) {
      await withSession(userId, async () => {
        const read = await commentsGET(request('/api/blogs/b-priv/comments'), params('b-priv'));
        assert.equal(read.status, 200);
        assert.equal((await read.json()).comments.length, 1);

        const like = await likePOST(postJson('/api/blogs/b-priv/like', {}), params('b-priv'));
        assert.equal(like.status, 200);
      });
    }

    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS n FROM comments WHERE blog_id = 'b-priv'").get().n,
      1,
    );
  } finally {
    context.restore();
  }
});
