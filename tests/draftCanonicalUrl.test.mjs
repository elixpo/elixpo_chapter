import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
import test from 'node:test';
import { memoryKV, sqliteD1, useRequestContext } from './support/d1.mjs';
import { normalizeCanonicalUrl } from '../lib/canonicalUrl.js';

register(new URL('./support/platformLoader.mjs', import.meta.url));

const { signSession } = await import('../lib/auth.js');
const { GET } = await import('../app/api/blogs/draft/route.js');
const { POST: publish } = await import('../app/api/blogs/publish/route.js');
let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {}
const skip = !DatabaseSync && 'node:sqlite is not available on this runtime';
const COOKIES = Symbol.for('lixblogs.test.cookies');

for (const status of ['published', 'draft', 'unlisted', 'scheduled']) {
  for (const canonical of [null, 'https://example.org/original']) {
    test(`reopening ${status} preserves canonical ${canonical ?? '(default)'}`, { skip }, async (t) => {
      const sqlite = new DatabaseSync(':memory:');
      const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
      const previousCookies = globalThis[COOKIES];
      const previousSecret = process.env.SESSION_SECRET;
      process.env.SESSION_SECRET = 'draft-canonical-test-secret';
      t.mock.method(globalThis, 'fetch', async () => new Response('{}', {
        headers: { 'Content-Type': 'application/json' },
      }));
      try {
        sqlite.exec('PRAGMA foreign_keys = ON');
        const migrations = new URL('../migrations/', import.meta.url);
        for (const file of fs.readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
          sqlite.exec(fs.readFileSync(new URL(file, migrations), 'utf8'));
        }
        sqlite.exec("INSERT INTO users (id, email, username, display_name) VALUES ('author', 'author@example.org', 'author', 'Author')");
        sqlite.prepare(`
          INSERT INTO blogs (id, slug, title, author_id, published_as, status, canonical_url)
          VALUES ('story', 'story', 'Original story', 'author', 'personal', ?, ?)
        `).run(status, canonical);
        const cookie = await signSession({ userId: 'author', sessionExpiresAt: Date.now() + 3600_000 });
        globalThis[COOKIES] = new Map([['lixblogs_session', { value: cookie }]]);

        const response = await GET(new Request('https://blogs.elixpo.com/api/blogs/draft?slugid=story'));
        assert.equal(response.status, 200);
        const { blog } = await response.json();
        assert.equal(blog.canonical_url, canonical);
        assert.equal(blog.reader_path, status === 'published' ? '/author/story' : null);
        const editorCanonical = blog.canonical_url || '';
        assert.deepEqual(normalizeCanonicalUrl(editorCanonical), { ok: true, value: canonical });

        // Use the reopened editor's canonical value in an actual publish request.
        const updated = await publish(new Request('https://blogs.elixpo.com/api/blogs/publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            slugid: blog.id,
            title: 'Updated story',
            publishAs: 'personal',
            canonicalUrl: editorCanonical,
            status: 'published',
            editorContent: [{ type: 'paragraph', content: [{ type: 'text', text:
              'One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twentyone.' }]}],
          }),
        }));
        assert.equal(updated.status, 200, await updated.text());
        assert.equal(sqlite.prepare("SELECT canonical_url FROM blogs WHERE id = 'story'").get().canonical_url, canonical);
      } finally {
        await context.settle();
        context.restore();
        if (previousCookies === undefined) delete globalThis[COOKIES];
        else globalThis[COOKIES] = previousCookies;
        if (previousSecret === undefined) delete process.env.SESSION_SECRET;
        else process.env.SESSION_SECRET = previousSecret;
        sqlite.close();
      }
    });
  }
}
