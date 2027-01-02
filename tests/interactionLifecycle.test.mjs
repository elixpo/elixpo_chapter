import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { signSession } = await import("../lib/auth.js");
const { POST: likePOST } = await import("../app/api/blogs/[slugid]/like/route.js");
const { POST: clapPOST } = await import("../app/api/blogs/[slugid]/clap/route.js");
const { POST: viewPOST } = await import("../app/api/blogs/[slugid]/view/route.js");
const { POST: progressPOST } = await import("../app/api/blogs/[slugid]/progress/route.js");
const { POST: bookmarkPOST } = await import("../app/api/library/bookmarks/route.js");

const COOKIES = Symbol.for("lixblogs.test.cookies");
const NOW = Math.floor(Date.now() / 1000);

const NON_LIVE_BLOGS = [
    { id: "b-draft", slug: "draft-post", status: "draft", deletedAt: null },
    { id: "b-scheduled", slug: "scheduled-post", status: "scheduled", deletedAt: null, scheduledAt: NOW + 3600 },
    { id: "b-trashed", slug: "trashed-post", status: "trashed", deletedAt: NOW, preDeleteStatus: "published" },
    { id: "b-soft-deleted", slug: "soft-deleted-post", status: "published", deletedAt: NOW },
    { id: "b-archived", slug: "archived-post", status: "archived", deletedAt: null },
    { id: "b-review", slug: "held-post", status: "under_review", deletedAt: null },
];

const LIVE_BLOGS = [
    { id: "b-published", slug: "published-post", status: "published", secret: 0, memberOnly: 0 },
    { id: "b-unlisted", slug: "unlisted-post", status: "unlisted", secret: 0, memberOnly: 0 },
    { id: "b-secret", slug: "secret-post", status: "published", secret: 1, memberOnly: 0 },
    { id: "b-member", slug: "member-post", status: "published", secret: 0, memberOnly: 1 },
];

function applyMigrations(sqlite) {
    sqlite.exec("PRAGMA foreign_keys = ON;");
    const dir = path.join(process.cwd(), "migrations");
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
        sqlite.exec(fs.readFileSync(path.join(dir, file), "utf8"));
    }
}

function setup() {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);

    const insertUser = sqlite.prepare(
        "INSERT INTO users (id, email, username, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    insertUser.run("u-author", "author@example.com", "author", "Author", NOW, NOW);
    insertUser.run("u-reader", "reader@example.com", "reader", "Reader", NOW, NOW);
    sqlite.exec("INSERT INTO namespaces (name, owner_type, owner_id) VALUES ('author', 'user', 'u-author'), ('reader', 'user', 'u-reader')");

    const insertBlog = sqlite.prepare(`
        INSERT INTO blogs (id, slugid, slug, title, content, author_id, published_as, status, scheduled_at, deleted_at,
            pre_delete_status, secret, member_only, read_time_minutes, created_at, updated_at, published_at)
        VALUES (?, ?, ?, ?, '[]', 'u-author', 'personal', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    `);
    for (const row of NON_LIVE_BLOGS) {
        insertBlog.run(row.id, row.id, row.slug, `Title ${row.slug}`, row.status, row.scheduledAt || null, row.deletedAt, row.preDeleteStatus || null, 0, 0, NOW, NOW, NOW);
        sqlite.prepare("INSERT INTO blog_tags (blog_id, tag) VALUES (?, 'technology')").run(row.id);
    }
    for (const row of LIVE_BLOGS) {
        insertBlog.run(row.id, row.id, row.slug, `Title ${row.slug}`, row.status, null, null, null, row.secret, row.memberOnly, NOW, NOW, NOW);
        sqlite.prepare("INSERT INTO blog_tags (blog_id, tag) VALUES (?, 'technology')").run(row.id);
    }

    const raw = sqliteD1(sqlite);
    const db = {
        ...raw,
        prepare(sql) { return raw.prepare(sql); },
        async batch(statements) {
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
    const context = useRequestContext({ DB: db, KV: memoryKV() });
    return { sqlite, db, context };
}

async function withSession(userId, fn) {
    process.env.SESSION_SECRET = "interaction-lifecycle-test-secret";
    const cookie = await signSession({ userId, sessionExpiresAt: Date.now() + 3600_000 });
    const previous = globalThis[COOKIES];
    globalThis[COOKIES] = new Map([["lixblogs_session", { value: cookie }]]);
    try {
        return await fn();
    } finally {
        if (previous === undefined) delete globalThis[COOKIES];
        else globalThis[COOKIES] = previous;
    }
}

function post(url, body, ip) {
    return new Request(`https://blogs.elixpo.com${url}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify(body),
    });
}

async function fireAllInteractions(blogId, ip = "203.0.113.10") {
    const params = { params: Promise.resolve({ slugid: blogId }) };
    return withSession("u-reader", async () => ({
        like: await likePOST(post(`/api/blogs/${blogId}/like`, {}), params),
        clap: await clapPOST(post(`/api/blogs/${blogId}/clap`, { count: 3 }), params),
        view: await viewPOST(post(`/api/blogs/${blogId}/view`, { referrer: "" }), params),
        progress: await progressPOST(post(`/api/blogs/${blogId}/progress`, { progress: 0.5, dwellSeconds: 40 }), params),
        bookmark: await bookmarkPOST(post("/api/library/bookmarks", { blogId })),
    }));
}

function sideEffects(sqlite, blogId) {
    const scalar = (sql, ...args) => sqlite.prepare(sql).get(...args).n;
    const counters = sqlite.prepare("SELECT like_count, clap_total, view_count FROM blogs WHERE id = ?").get(blogId);
    return {
        likes: scalar("SELECT COUNT(*) AS n FROM likes WHERE blog_id = ?", blogId),
        claps: scalar("SELECT COUNT(*) AS n FROM claps WHERE blog_id = ?", blogId),
        views: scalar("SELECT COUNT(*) AS n FROM blog_views WHERE blog_id = ?", blogId),
        bookmarks: scalar("SELECT COUNT(*) AS n FROM bookmarks WHERE blog_id = ?", blogId),
        readHistory: scalar("SELECT COUNT(*) AS n FROM read_history WHERE blog_id = ?", blogId),
        signals: scalar("SELECT COUNT(*) AS n FROM user_signals WHERE blog_id = ?", blogId),
        analytics: scalar("SELECT COUNT(*) AS n FROM analytics_events WHERE blog_id = ?", blogId),
        likeNotifications: scalar("SELECT COUNT(*) AS n FROM notifications WHERE target_id = ? AND type = 'like'", blogId),
        counters: {
            like: counters.like_count,
            clap: counters.clap_total,
            view: counters.view_count,
        },
    };
}

const EMPTY_EFFECTS = {
    likes: 0,
    claps: 0,
    views: 0,
    bookmarks: 0,
    readHistory: 0,
    signals: 0,
    analytics: 0,
    likeNotifications: 0,
    counters: { like: 0, clap: 0, view: 0 },
};

for (const row of NON_LIVE_BLOGS) {
    test(`non-live post (${row.status}${row.deletedAt ? " with deleted_at" : ""}) rejects all five interaction writes with 404 and no side effects`, async () => {
        const { sqlite, context } = setup();
        try {
            const res = await fireAllInteractions(row.id);
            for (const [name, response] of Object.entries(res)) {
                assert.equal(response.status, 404, `${name} status`);
                assert.deepEqual(await response.json(), { error: "Blog not found" }, `${name} body`);
            }
            assert.deepEqual(sideEffects(sqlite, row.id), EMPTY_EFFECTS);

            const bookmarks = await withSession("u-reader", async () => {
                const { GET } = await import("../app/api/library/bookmarks/route.js");
                return GET(new Request("https://blogs.elixpo.com/api/library/bookmarks"));
            });
            assert.deepEqual((await bookmarks.json()).bookmarks, []);
        } finally {
            context.restore();
        }
    });
}

test("interaction counts and rows do not accumulate on a trashed post or resurface after restore", async () => {
    const { sqlite, context } = setup();
    try {
        const before = await fireAllInteractions("b-trashed");
        assert.equal(before.like.status, 404);

        await fireAllInteractions("b-trashed");
        sqlite.exec(`
            UPDATE blogs SET status = pre_delete_status, deleted_at = NULL, pre_delete_status = NULL, updated_at = ${NOW}
            WHERE id = 'b-trashed';
        `);

        assert.deepEqual(sideEffects(sqlite, "b-trashed"), EMPTY_EFFECTS);

        const after = await fireAllInteractions("b-trashed", "198.51.100.20");
        assert.equal(after.like.status, 200);
        assert.equal(after.clap.status, 200);
        assert.equal(after.view.status, 200);
        assert.equal(after.progress.status, 200);
        assert.equal(after.bookmark.status, 200);

        const restored = sideEffects(sqlite, "b-trashed");
        assert.equal(restored.likes, 1);
        assert.equal(restored.counters.like, 1);
        assert.equal(restored.views, 1);
        assert.equal(restored.bookmarks, 1);
        assert.equal(restored.readHistory, 1);
        assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
        context.restore();
    }
});

for (const row of LIVE_BLOGS) {
    test(`live ${row.slug} (secret=${row.secret}, member_only=${row.memberOnly}) still accepts all five interaction writes`, async () => {
        const { sqlite, context } = setup();
        try {
            const res = await fireAllInteractions(row.id);
            for (const [name, response] of Object.entries(res)) {
                assert.equal(response.status, 200, `${name} status`);
            }
            const effects = sideEffects(sqlite, row.id);
            assert.equal(effects.likes, 1);
            assert.equal(effects.claps, 1);
            assert.equal(effects.views, 1);
            assert.equal(effects.bookmarks, 1);
            assert.equal(effects.readHistory, 1);
            assert.equal(effects.signals, 3);
            assert.equal(effects.analytics, 2);
            assert.deepEqual(effects.counters, { like: 1, clap: 3, view: 1 });

            const bookmarkList = await withSession("u-reader", async () => {
                const { GET } = await import("../app/api/library/bookmarks/route.js");
                return GET(new Request("https://blogs.elixpo.com/api/library/bookmarks"));
            });
            assert.equal((await bookmarkList.json()).bookmarks.length, 1);
            assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
        } finally {
            context.restore();
        }
    });
}
