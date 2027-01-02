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
      (id, slug, title, content, author_id, published_as, status, allow_comments, secret, like_count, clap_total, created_at, updated_at, published_at)
    VALUES
      ('b-open', 'open-post', 'Open Post', '[]', 'u-author', 'personal', 'published', 1, 0, 3, 7, ${NOW}, ${NOW}, ${NOW}),
      ('b-priv', 'private-post', 'Private Org Post', '[]', 'u-author', 'org:org-priv', 'published', 1, 0, 5, 11, ${NOW}, ${NOW}, ${NOW}),
      ('b-draft', 'draft-post', 'Draft Post', '[]', 'u-author', 'personal', 'draft', 1, 0, 2, 4, ${NOW}, ${NOW}, NULL),
      ('b-trashed', 'trashed-post', 'Trashed Post', '[]', 'u-author', 'personal', 'trashed', 1, 0, 9, 13, ${NOW}, ${NOW}, ${NOW});

    INSERT INTO likes (blog_id, user_id, created_at) VALUES
      ('b-priv', 'u-author', ${NOW}),
      ('b-draft', 'u-author', ${NOW}),
      ('b-trashed', 'u-author', ${NOW}),
      ('b-open', 'u-author', ${NOW});

    INSERT INTO claps (user_id, blog_id, count, created_at, updated_at) VALUES
      ('u-author', 'b-priv', 11, ${NOW}, ${NOW}),
      ('u-author', 'b-draft', 4, ${NOW}, ${NOW}),
      ('u-author', 'b-trashed', 13, ${NOW}, ${NOW}),
      ('u-author', 'b-open', 7, ${NOW}, ${NOW});
  `);
  const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
  return { context };
}

async function withSession(userId, callback) {
  process.env.SESSION_SECRET = 'hidden-blog-interaction-counts-test-secret';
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
const request = (url) => new Request(`${SITE}${url}`);

test('like and clap GET hide counts for trashed, draft, and private-org posts', { skip }, async () => {
  const { context } = setup();
  try {
    const { GET: likeGET } = await import('../app/api/blogs/[slugid]/like/route.js');
    const { GET: clapGET } = await import('../app/api/blogs/[slugid]/clap/route.js');

    for (const hidden of ['b-priv', 'b-draft', 'b-trashed']) {
      const anonLike = await likeGET(request(`/api/blogs/${hidden}/like`), params(hidden));
      assert.equal(anonLike.status, 404);
      const anonClap = await clapGET(request(`/api/blogs/${hidden}/clap`), params(hidden));
      assert.equal(anonClap.status, 404);

      await withSession('u-reader', async () => {
        const like = await likeGET(request(`/api/blogs/${hidden}/like`), params(hidden));
        assert.equal(like.status, 404);
        assert.doesNotMatch(await like.text(), /"count":[1-9]/);

        const clap = await clapGET(request(`/api/blogs/${hidden}/clap`), params(hidden));
        assert.equal(clap.status, 404);
        assert.doesNotMatch(await clap.text(), /"totalClaps":[1-9]/);
      });
    }

    await withSession('u-author', async () => {
      for (const hidden of ['b-draft', 'b-trashed']) {
        const like = await likeGET(request(`/api/blogs/${hidden}/like`), params(hidden));
        assert.equal(like.status, 404);
        const clap = await clapGET(request(`/api/blogs/${hidden}/clap`), params(hidden));
        assert.equal(clap.status, 404);
      }
      const ownLike = await likeGET(request('/api/blogs/b-priv/like'), params('b-priv'));
      assert.equal(ownLike.status, 200);
    });

    await withSession('u-org-member', async () => {
      const like = await likeGET(request('/api/blogs/b-priv/like'), params('b-priv'));
      assert.equal(like.status, 200);
      assert.equal((await like.json()).count, 1);

      const clap = await clapGET(request('/api/blogs/b-priv/clap'), params('b-priv'));
      assert.equal(clap.status, 200);
      assert.equal((await clap.json()).totalClaps, 11);
    });

    const openLike = await likeGET(request('/api/blogs/b-open/like'), params('b-open'));
    assert.equal(openLike.status, 200);
    assert.deepEqual(await openLike.json(), { liked: false, count: 1 });

    const openClap = await clapGET(request('/api/blogs/b-open/clap'), params('b-open'));
    assert.equal(openClap.status, 200);
    assert.deepEqual(await openClap.json(), { userClaps: 0, totalClaps: 7 });
  } finally {
    context.restore();
  }
});
