import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { signSession } = await import("../lib/auth.js");
const { getBlogCanonicalPath } = await import("../lib/blogUrl.js");
const { canEditBlog } = await import("../lib/permissions.js");
const { listPublicStories, publicStoryPath } = await import("../lib/publicDiscovery.js");
const {
    fetchPublicSitemapRows,
    loadPublicSitemapRows,
    publicBlogPath,
} = await import("../lib/sitemapData.js");
const { PUBLIC_SITEMAP_CACHE_KEY } = await import("../lib/cache.js");
const { DELETE: deleteOrg } = await import("../app/api/orgs/route.js");
const { GET: resolveGet } = await import("../app/api/resolve/route.js");
const { GET: feedGet } = await import("../app/api/feed/route.js");

const COOKIES = Symbol.for("lixblogs.test.cookies");
const NOW = Math.floor(Date.now() / 1000);

function applyMigrations(sqlite) {
    sqlite.exec("PRAGMA foreign_keys = ON;");
    const dir = path.join(process.cwd(), "migrations");
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
        sqlite.exec(fs.readFileSync(path.join(dir, file), "utf8"));
    }
}

function setup({ wrapDb } = {}) {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);

    const insertUser = sqlite.prepare(
        "INSERT INTO users (id, email, username, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    insertUser.run("u-alice", "alice@example.com", "alice", "Alice", NOW, NOW);
    insertUser.run("u-bob", "bob@example.com", "bob", "Bob", NOW, NOW);
    insertUser.run("u-carol", "carol@example.com", "carol", "Carol", NOW, NOW);

    sqlite.exec(`
        INSERT INTO namespaces (name, owner_type, owner_id) VALUES
            ('alice', 'user', 'u-alice'),
            ('bob', 'user', 'u-bob'),
            ('carol', 'user', 'u-carol'),
            ('acme', 'org', 'o-acme'),
            ('otherorg', 'org', 'o-other');

        INSERT INTO orgs (id, slug, name, owner_id, visibility) VALUES
            ('o-acme', 'acme', 'Acme Labs', 'u-alice', 'public'),
            ('o-other', 'otherorg', 'Other Org', 'u-carol', 'public');

        INSERT INTO org_members (org_id, user_id, role) VALUES
            ('o-acme', 'u-alice', 'admin'),
            ('o-acme', 'u-bob', 'write'),
            ('o-other', 'u-carol', 'admin');

        INSERT INTO collections (id, org_id, name, slug, created_by) VALUES
            ('c-acme', 'o-acme', 'Engineering', 'engineering', 'u-alice'),
            ('c-other', 'o-other', 'Other Collection', 'other-collection', 'u-carol');

        INSERT INTO blogs (id, slugid, slug, title, content, author_id, published_as, collection_id, status, secret, read_time_minutes, created_at, updated_at, published_at)
        VALUES
            ('b-pub', 'b-pub', 'launch-post', 'Launch Post', '[]', 'u-bob', 'org:o-acme', 'c-acme', 'published', 0, 2, ${NOW - 100}, ${NOW - 100}, ${NOW - 100}),
            ('b-draft', 'b-draft', 'draft-notes', 'Draft Notes', '[]', 'u-alice', 'org:o-acme', 'c-acme', 'draft', 0, 2, ${NOW - 90}, ${NOW - 90}, NULL),
            ('b-trashed', 'b-trashed', 'old-post', 'Old Post', '[]', 'u-bob', 'org:o-acme', 'c-acme', 'trashed', 0, 2, ${NOW - 200}, ${NOW - 80}, ${NOW - 200}),
            ('b-secret', 'b-secret', 'anon-notes', 'Anon Notes', '[]', 'u-bob', 'org:o-acme', 'c-acme', 'published', 1, 2, ${NOW - 40}, ${NOW - 40}, ${NOW - 40}),
            ('b-other', 'b-other', 'other-story', 'Other Story', '[]', 'u-carol', 'org:o-other', 'c-other', 'published', 0, 2, ${NOW - 60}, ${NOW - 60}, ${NOW - 60}),
            ('b-personal', 'b-personal', 'personal-story', 'Personal Story', '[]', 'u-alice', 'personal', NULL, 'published', 0, 2, ${NOW - 50}, ${NOW - 50}, ${NOW - 50});

        INSERT INTO blog_co_authors (blog_id, user_id, role, status) VALUES
            ('b-pub', 'u-carol', 'editor', 'accepted');
    `);
    sqlite.prepare(
        "UPDATE blogs SET deleted_at = ?, pre_delete_status = 'published' WHERE id = 'b-trashed'",
    ).run(NOW - 80);

    sqlite.exec(`
        INSERT INTO follows (follower_id, following_id, following_type) VALUES
            ('u-bob', 'o-acme', 'org'),
            ('u-carol', 'o-acme', 'org'),
            ('u-bob', 'u-alice', 'user'),
            ('u-bob', 'o-other', 'org');

        INSERT INTO mutes (user_id, target_type, target_id) VALUES
            ('u-bob', 'org', 'o-acme'),
            ('u-bob', 'org', 'o-other'),
            ('u-bob', 'author', 'u-alice');

        INSERT INTO org_links (org_id, position, name, url) VALUES
            ('o-acme', 0, 'Site', 'https://acme.example.com');

        INSERT INTO org_invites (id, org_id, role, created_by) VALUES
            ('inv-1', 'o-acme', 'write', 'u-alice');

        INSERT INTO org_member_invites (id, org_id, email, role, status, invited_by, invite_token) VALUES
            ('omi-1', 'o-acme', 'new@example.com', 'write', 'pending', 'u-alice', 'tok-omi-1');

        INSERT INTO creator_follow_events (id, target_type, target_id, follower_id, delta) VALUES
            ('cfe-acme', 'org', 'o-acme', 'u-bob', 1),
            ('cfe-other', 'org', 'o-other', 'u-bob', 1);
    `);

    const baseDb = sqliteD1(sqlite);
    const db = {
        prepare: (sql) => baseDb.prepare(sql),
        batch: async (statements) => {
            sqlite.exec("BEGIN IMMEDIATE");
            try {
                const results = [];
                for (const item of statements) results.push(await item.run());
                sqlite.exec("COMMIT");
                return results;
            } catch (error) {
                sqlite.exec("ROLLBACK");
                throw error;
            }
        },
    };
    const kv = memoryKV();
    const activeDb = wrapDb ? wrapDb(db, sqlite) : db;
    const context = useRequestContext({ DB: activeDb, KV: kv });
    return { sqlite, db: activeDb, kv, context };
}

async function withSession(userId, fn) {
    process.env.SESSION_SECRET = "org-deletion-test-secret";
    const cookie = userId
        ? await signSession({ userId, sessionExpiresAt: Date.now() + 3600_000 })
        : null;
    const previous = globalThis[COOKIES];
    globalThis[COOKIES] = cookie
        ? new Map([["lixblogs_session", { value: cookie }]])
        : new Map();
    try {
        return await fn();
    } finally {
        if (previous === undefined) delete globalThis[COOKIES];
        else globalThis[COOKIES] = previous;
    }
}

function callDeleteOrg(body) {
    return deleteOrg(
        new Request("https://blogs.elixpo.com/api/orgs", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        }),
        { params: Promise.resolve({}) },
    );
}

function blogRow(sqlite, id) {
    return sqlite.prepare(
        "SELECT id, author_id, published_as, collection_id, status FROM blogs WHERE id = ?",
    ).get(id);
}

function countWhere(sqlite, table, col, value) {
    return sqlite.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${col} = ?`).get(value).c;
}

function resolveUrl(query) {
    return resolveGet(new Request(`https://blogs.elixpo.com/api/resolve?${new URLSearchParams(query)}`));
}

test("org delete re-homes all org blogs to their authors' personal publication without deleting stories", async () => {
    const { sqlite, context } = setup();
    try {
        const res = await withSession("u-alice", () => callDeleteOrg({ orgId: "o-acme" }));
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { ok: true });

        const pub = blogRow(sqlite, "b-pub");
        assert.equal(pub.published_as, "personal");
        assert.equal(pub.author_id, "u-bob");
        assert.equal(pub.collection_id, null);
        assert.equal(pub.status, "published");

        const draft = blogRow(sqlite, "b-draft");
        assert.equal(draft.published_as, "personal");
        assert.equal(draft.author_id, "u-alice");
        assert.equal(draft.collection_id, null);
        assert.equal(draft.status, "draft");

        const trashed = blogRow(sqlite, "b-trashed");
        assert.equal(trashed.published_as, "personal");
        assert.equal(trashed.status, "trashed");

        const secret = blogRow(sqlite, "b-secret");
        assert.equal(secret.published_as, "personal");
        assert.equal(secret.collection_id, null);
        assert.equal(sqlite.prepare("SELECT secret FROM blogs WHERE id = 'b-secret'").get().secret, 1);

        assert.equal(countWhere(sqlite, "orgs", "id", "o-acme"), 0);
        assert.equal(countWhere(sqlite, "org_members", "org_id", "o-acme"), 0);
        assert.equal(countWhere(sqlite, "collections", "org_id", "o-acme"), 0);
        assert.equal(countWhere(sqlite, "namespaces", "name", "acme"), 0);
        assert.equal(countWhere(sqlite, "org_invites", "org_id", "o-acme"), 0);
        assert.equal(countWhere(sqlite, "org_member_invites", "org_id", "o-acme"), 0);
        assert.equal(countWhere(sqlite, "org_links", "org_id", "o-acme"), 0);

        const other = blogRow(sqlite, "b-other");
        assert.equal(other.published_as, "org:o-other");
        assert.equal(other.collection_id, "c-other");
        assert.equal(blogRow(sqlite, "b-personal").published_as, "personal");
        assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
        context.restore();
    }
});

test("re-homed published blog resolves at its canonical author URL, short link, and author profile", async () => {
    const { sqlite, db, context } = setup();
    try {
        await withSession("u-alice", () => callDeleteOrg({ orgId: "o-acme" }));

        const canonical = await getBlogCanonicalPath(db, "b-pub");
        assert.equal(canonical, "/bob/launch-post");

        const authorResolve = await resolveUrl({ name: "bob", slug: "launch-post" });
        assert.equal(authorResolve.status, 200);
        const authorData = await authorResolve.json();
        assert.equal(authorData.type, "blog");
        assert.equal(authorData.blog.id, "b-pub");
        assert.equal(authorData.owner?.username, "bob");

        const shortResolve = await resolveUrl({ name: "b-pub" });
        assert.equal(shortResolve.status, 200);
        const shortData = await shortResolve.json();
        assert.equal(shortData.type, "redirect");
        assert.equal(shortData.location, "/bob/launch-post");

        const secretShort = await (await resolveUrl({ name: "b-secret" })).json();
        assert.equal(secretShort.type, "blog");
        assert.equal(secretShort.owner, null);
        assert.equal(secretShort.blog.author_id, undefined);

        const profileResolve = await resolveUrl({ name: "bob" });
        assert.equal(profileResolve.status, 200);
        const profileData = await profileResolve.json();
        assert.ok(profileData.blogs.some((b) => b.id === "b-pub"));

        const oldOrgUrl = await resolveUrl({ name: "acme", slug: "launch-post" });
        assert.equal(oldOrgUrl.status, 404);
        assert.equal(countWhere(sqlite, "blog_co_authors", "blog_id", "b-pub"), 1);
    } finally {
        context.restore();
    }
});

test("re-homed blog is unaffected when another org claims the released handle", async () => {
    const { sqlite, context } = setup();
    try {
        await withSession("u-alice", () => callDeleteOrg({ orgId: "o-acme" }));

        sqlite.exec(`
            INSERT INTO users (id, email, username, display_name) VALUES
                ('u-dave', 'dave@example.com', 'dave', 'Dave');
            INSERT INTO orgs (id, slug, name, owner_id, visibility) VALUES
                ('o-new', 'acme', 'New Acme', 'u-dave', 'public');
            INSERT INTO namespaces (name, owner_type, owner_id) VALUES
                ('acme', 'org', 'o-new');
        `);

        const authorResolve = await resolveUrl({ name: "bob", slug: "launch-post" });
        assert.equal(authorResolve.status, 200);
        const newOrgResolve = await resolveUrl({ name: "acme", slug: "launch-post" });
        assert.equal(newOrgResolve.status, 404);
    } finally {
        context.restore();
    }
});

test("re-homed blog keeps author and accepted editor co-author edit access", async () => {
    const { db, context } = setup();
    try {
        await withSession("u-alice", () => callDeleteOrg({ orgId: "o-acme" }));
        assert.deepEqual(await canEditBlog(db, "b-pub", "u-bob"), { ok: true });
        assert.deepEqual(await canEditBlog(db, "b-pub", "u-carol"), { ok: true });
    } finally {
        context.restore();
    }
});

test("home feed and public discovery links for re-homed story resolve without 404", async () => {
    const { context } = setup();
    try {
        await withSession("u-alice", () => callDeleteOrg({ orgId: "o-acme" }));

        const feedRes = await withSession(null, () =>
            feedGet(new Request("https://blogs.elixpo.com/api/feed?limit=20")));
        assert.equal(feedRes.status, 200);
        const feedData = await feedRes.json();
        const feedItem = feedData.posts.find((p) => p.id === "b-pub");
        assert.ok(feedItem, "re-homed story should remain in feed");
        assert.equal(feedItem.org, null);

        const cardOwner = feedItem.org?.slug || feedItem.author?.username;
        const cardResolve = await resolveUrl({ name: cardOwner, slug: feedItem.slug });
        assert.equal(cardResolve.status, 200);

        const discovery = await listPublicStories({ page: 1, pageSize: 20 });
        const story = discovery.stories.find((s) => s.id === "b-pub");
        assert.ok(story, "re-homed story should remain in public discovery");
        const storyPath = publicStoryPath(story);
        assert.equal(storyPath, "/bob/launch-post");
        const parts = storyPath.split("/").filter(Boolean);
        const storyResolve = await resolveUrl({ name: parts[0], slug: parts[1] });
        assert.equal(storyResolve.status, 200);
    } finally {
        context.restore();
    }
});

test("org delete invalidates cached public sitemap and re-homed post stays in fresh sitemap", async () => {
    const { db, kv, context } = setup();
    try {
        const beforeRows = await loadPublicSitemapRows();
        assert.ok(beforeRows.blogs.some((r) => r.slug === "launch-post" && publicBlogPath(r)?.startsWith("/acme/")));
        assert.equal(kv.store.has(PUBLIC_SITEMAP_CACHE_KEY), true);

        await withSession("u-alice", () => callDeleteOrg({ orgId: "o-acme" }));
        assert.equal(kv.store.has(PUBLIC_SITEMAP_CACHE_KEY), false);

        const freshRows = await loadPublicSitemapRows();
        const row = freshRows.blogs.find((r) => r.slug === "launch-post");
        assert.ok(row, "re-homed post must remain in public sitemap");
        assert.equal(publicBlogPath(row), "/bob/launch-post");
        assert.equal(freshRows.orgs.some((o) => o.slug === "acme"), false);
        assert.equal(freshRows.collections.some((c) => c.cslug === "engineering"), false);

        const direct = await fetchPublicSitemapRows(db);
        assert.ok(direct.blogs.some((r) => r.slug === "launch-post"));
    } finally {
        context.restore();
    }
});

test("org delete cleans org follows and mutes without touching unrelated follows or mutes", async () => {
    const { sqlite, context } = setup();
    try {
        await withSession("u-alice", () => callDeleteOrg({ orgId: "o-acme" }));

        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM follows WHERE following_type = 'org' AND following_id = 'o-acme'").get().c, 0);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM mutes WHERE target_type = 'org' AND target_id = 'o-acme'").get().c, 0);

        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM follows WHERE following_id = 'o-other'").get().c, 1);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM follows WHERE following_type = 'user' AND following_id = 'u-alice'").get().c, 1);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM mutes WHERE target_type = 'org' AND target_id = 'o-other'").get().c, 1);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM mutes WHERE target_type = 'author'").get().c, 1);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM creator_follow_events WHERE target_type = 'org' AND target_id = 'o-acme'").get().c, 0);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM creator_follow_events WHERE target_type = 'org' AND target_id = 'o-other'").get().c, 1);
    } finally {
        context.restore();
    }
});

test("failed org row delete rolls back all blog updates, child deletes, and namespace release atomically", async () => {
    const { sqlite, context } = setup();
    sqlite.exec(`
        CREATE TRIGGER fail_org_row_delete BEFORE DELETE ON orgs
        BEGIN SELECT RAISE(ABORT, 'simulated org delete failure'); END;
    `);
    try {
        const res = await withSession("u-alice", () => callDeleteOrg({ orgId: "o-acme" }));
        assert.equal(res.status, 500);

        assert.equal(countWhere(sqlite, "orgs", "id", "o-acme"), 1);
        assert.equal(countWhere(sqlite, "org_members", "org_id", "o-acme"), 2);
        assert.equal(countWhere(sqlite, "collections", "org_id", "o-acme"), 1);
        assert.equal(countWhere(sqlite, "org_links", "org_id", "o-acme"), 1);
        assert.equal(countWhere(sqlite, "org_invites", "org_id", "o-acme"), 1);
        assert.equal(countWhere(sqlite, "namespaces", "name", "acme"), 1);
        assert.equal(blogRow(sqlite, "b-pub").published_as, "org:o-acme");
        assert.equal(blogRow(sqlite, "b-pub").collection_id, "c-acme");
        assert.equal(blogRow(sqlite, "b-secret").published_as, "org:o-acme");
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM follows WHERE following_type = 'org' AND following_id = 'o-acme'").get().c, 2);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM mutes WHERE target_type = 'org' AND target_id = 'o-acme'").get().c, 1);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM creator_follow_events WHERE target_type = 'org' AND target_id = 'o-acme'").get().c, 1);
    } finally {
        context.restore();
    }
});

test("unbatched per-statement deletes are not used: org cleanup runs through db.batch", async () => {
    let batchCalls = 0;
    const { sqlite, context } = setup({
        wrapDb: (baseDb) => {
            const wrapStmt = (stmt, sql, params = []) => ({
                sql,
                params,
                bind: (...args) => wrapStmt(stmt.bind(...args), sql, args),
                first: () => stmt.first(),
                all: () => stmt.all(),
                run: () => {
                    if (/DELETE FROM (orgs|org_members|collections|follows)/.test(sql)) {
                        throw new Error(`unbatched delete should not run: ${sql}`);
                    }
                    return stmt.run();
                },
            });
            return {
                prepare: (sql) => wrapStmt(baseDb.prepare(sql), sql),
                async batch(stmts) {
                    batchCalls += 1;
                    return baseDb.batch(stmts.map((s) => baseDb.prepare(s.sql).bind(...s.params)));
                },
            };
        },
    });
    try {
        const res = await withSession("u-alice", () => callDeleteOrg({ orgId: "o-acme" }));
        assert.equal(res.status, 200);
        assert.equal(batchCalls, 1);
        assert.equal(countWhere(sqlite, "orgs", "id", "o-acme"), 0);
    } finally {
        context.restore();
    }
});

test("auth, owner-only, and missing orgId guards are preserved", async () => {
    const { sqlite, context } = setup();
    try {
        const anon = await withSession(null, () => callDeleteOrg({ orgId: "o-acme" }));
        assert.equal(anon.status, 401);

        const noId = await withSession("u-alice", () => callDeleteOrg({}));
        assert.equal(noId.status, 400);

        sqlite.prepare("UPDATE org_members SET role = 'admin' WHERE org_id = 'o-acme' AND user_id = 'u-bob'").run();
        const nonOwnerAdmin = await withSession("u-bob", () => callDeleteOrg({ orgId: "o-acme" }));
        assert.equal(nonOwnerAdmin.status, 403);

        const strangerOtherOrg = await withSession("u-alice", () => callDeleteOrg({ orgId: "o-other" }));
        assert.equal(strangerOtherOrg.status, 403);

        const missingOrg = await withSession("u-alice", () => callDeleteOrg({ orgId: "o-missing" }));
        assert.equal(missingOrg.status, 403);

        assert.equal(countWhere(sqlite, "orgs", "id", "o-acme"), 1);
        assert.equal(countWhere(sqlite, "org_members", "org_id", "o-acme"), 2);
        assert.equal(blogRow(sqlite, "b-pub").published_as, "org:o-acme");
    } finally {
        context.restore();
    }
});
