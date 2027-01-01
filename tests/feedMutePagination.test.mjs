import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import test from "node:test";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { signSession } = await import("../lib/auth.js");
const { STAFF_ORG_ID } = await import("../lib/staff.js");

let DatabaseSync;
try {
    ({ DatabaseSync } = await import("node:sqlite"));
} catch {}
const skip = !DatabaseSync && "node:sqlite is not available on this runtime";

const COOKIES = Symbol.for("lixblogs.test.cookies");

function applyMigrations(sqlite) {
    sqlite.exec("PRAGMA foreign_keys = ON;");
    const dir = path.join(process.cwd(), "migrations");
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
        sqlite.exec(fs.readFileSync(path.join(dir, file), "utf8"));
    }
}

function addBlog(sqlite, { id, authorId, publishedAs = "personal", title, publishedAt, secret = 0, likeCount = 0, tags = [] }) {
    const slug = `${id}-slug`;
    sqlite.prepare(`
        INSERT INTO blogs (id, slugid, slug, title, excerpt, author_id, published_as, status,
            secret, read_time_minutes, like_count, published_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'published', ?, 3, ?, ?, ?, ?)
    `).run(id, id, slug, title || id, `Excerpt for ${id}`, authorId, publishedAs, secret, likeCount, publishedAt, publishedAt, publishedAt);
    for (const tag of tags) {
        sqlite.prepare("INSERT INTO blog_tags (blog_id, tag) VALUES (?, ?)").run(id, tag);
    }
}

function setup() {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const now = Math.floor(Date.now() / 1000);
    sqlite.exec(`
        INSERT INTO users (id, email, username, display_name) VALUES
            ('u-reader', 'reader@example.com', 'reader', 'Reader'),
            ('u-muted', 'muted@example.com', 'mutedauthor', 'Muted Author'),
            ('u-keep', 'keep@example.com', 'keepauthor', 'Keep Author'),
            ('u-other', 'other@example.com', 'otherauthor', 'Other Author'),
            ('u-org-owner', 'orgowner@example.com', 'orgowner', 'Org Owner');

        INSERT INTO orgs (id, slug, name, owner_id, visibility) VALUES
            ('org-muted', 'muted-org', 'Muted Org', 'u-org-owner', 'public'),
            ('${STAFF_ORG_ID}', 'elixpo', 'Elixpo Staff', 'u-org-owner', 'public');
    `);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, now, context };
}

async function asUser(userId, fn) {
    process.env.SESSION_SECRET = "feed-mute-pagination-test-secret";
    const previous = globalThis[COOKIES];
    const cookie = await signSession({ userId, sessionExpiresAt: Date.now() + 3600_000 });
    globalThis[COOKIES] = new Map([["lixblogs_session", { value: cookie }]]);
    try {
        return await fn();
    } finally {
        if (previous === undefined) delete globalThis[COOKIES];
        else globalThis[COOKIES] = previous;
        delete process.env.SESSION_SECRET;
    }
}

function request(url, options = {}) {
    return new Request(`https://blogs.elixpo.com${url}`, options);
}

async function mute(sessionUserId, payload) {
    const { POST } = await import("../app/api/mutes/route.js");
    return asUser(sessionUserId, async () => {
        const res = await POST(request("/api/mutes", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        }));
        assert.equal(res.status, 200);
    });
}

async function feedGet(sessionUserId, url) {
    const { GET } = await import("../app/api/feed/route.js");
    return asUser(sessionUserId, async () => {
        const res = await GET(request(url));
        assert.equal(res.status, 200);
        return res.json();
    });
}

function assertForeignKeysClean(sqlite) {
    assert.equal(sqlite.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
    assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
}

test("tag feed applies author mutes before SQL pagination instead of returning an empty page with hasMore", { skip }, async () => {
    const { sqlite, now, context } = setup();
    try {
        for (let i = 0; i < 10; i++) {
            addBlog(sqlite, { id: `m-${i}`, authorId: "u-muted", publishedAt: now - 100 - i, tags: ["tech"] });
        }
        for (let i = 0; i < 10; i++) {
            addBlog(sqlite, { id: `o-${i}`, authorId: "u-other", publishedAt: now - 500 - i, tags: ["tech"] });
        }
        await mute("u-reader", { targetType: "author", targetId: "u-muted" });

        const page1 = await feedGet("u-reader", "/api/feed?tag=tech&limit=8&page=1");
        assert.equal(page1.posts.length, 8, "page 1 must be full of unmuted posts, not starved by muted SQL rows");
        assert.ok(page1.posts.every((p) => p.author_id === "u-other"), "no muted-author posts on page 1");
        assert.equal(page1.hasMore, true);

        const page2 = await feedGet("u-reader", "/api/feed?tag=tech&limit=8&page=2");
        assert.equal(page2.posts.length, 2, "page 2 gets the remaining unmuted posts without overlap");
        assert.equal(page2.hasMore, false);

        const allIds = [...page1.posts, ...page2.posts].map((p) => p.id);
        assert.equal(new Set(allIds).size, 10);
        assert.deepEqual([...allIds].sort(), Array.from({ length: 10 }, (_, i) => `o-${i}`).sort());
        assertForeignKeysClean(sqlite);
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("following feed fills pages with unmuted posts across page boundaries", { skip }, async () => {
    const { sqlite, now, context } = setup();
    try {
        sqlite.exec(`
            INSERT INTO follows (follower_id, following_id, following_type) VALUES
                ('u-reader', 'u-muted', 'user'),
                ('u-reader', 'u-keep', 'user');
        `);
        for (let i = 0; i < 12; i++) {
            addBlog(sqlite, { id: `fm-${i}`, authorId: "u-muted", publishedAt: now - 100 - i * 2, tags: ["life"] });
        }
        for (let i = 0; i < 10; i++) {
            addBlog(sqlite, { id: `fk-${i}`, authorId: "u-keep", publishedAt: now - 101 - i * 2, tags: ["life"] });
        }
        await mute("u-reader", { targetType: "author", targetId: "u-muted" });

        const page1 = await feedGet("u-reader", "/api/feed?filter=following&limit=6&page=1");
        assert.equal(page1.posts.length, 6);
        assert.ok(page1.posts.every((p) => p.author_id === "u-keep"));
        assert.equal(page1.hasMore, true);

        const page2 = await feedGet("u-reader", "/api/feed?filter=following&limit=6&page=2");
        assert.equal(page2.posts.length, 4, "page 2 contains the 4 remaining unmuted posts, not a short window");
        assert.ok(page2.posts.every((p) => p.author_id === "u-keep"));
        assert.equal(page2.hasMore, false);

        const combined = [...page1.posts, ...page2.posts].map((p) => p.id).sort();
        assert.deepEqual(combined, Array.from({ length: 10 }, (_, i) => `fk-${i}`).sort());
        assertForeignKeysClean(sqlite);
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("org and tag mutes apply before SQL paging and match filterMuted secret-post exemption", { skip }, async () => {
    const { sqlite, now, context } = setup();
    try {
        for (let i = 0; i < 6; i++) {
            addBlog(sqlite, { id: `orgp-${i}`, authorId: "u-org-owner", publishedAs: "org:org-muted", publishedAt: now - 100 - i, tags: ["crypto"] });
        }
        for (let i = 0; i < 5; i++) {
            addBlog(sqlite, { id: `plain-${i}`, authorId: "u-other", publishedAt: now - 300 - i, tags: ["crypto"] });
        }
        addBlog(sqlite, { id: "secret-muted", authorId: "u-muted", publishedAt: now - 20, secret: 1, tags: ["secrettag"] });
        addBlog(sqlite, { id: "secret-other", authorId: "u-other", publishedAt: now - 400, secret: 0, tags: ["secrettag"] });

        await mute("u-reader", { targetType: "org", targetId: "org-muted" });
        await mute("u-reader", { targetType: "author", targetId: "u-muted" });

        const orgPage = await feedGet("u-reader", "/api/feed?tag=crypto&limit=6&page=1");
        assert.equal(orgPage.posts.length, 5, "org-mute must apply before SQL LIMIT, not empty the page");
        assert.ok(orgPage.posts.every((p) => p.author_id === "u-other" && p.published_as === "personal"));
        assert.equal(orgPage.hasMore, false);

        await mute("u-reader", { targetType: "tag", targetId: "Crypto" });
        const tagPage = await feedGet("u-reader", "/api/feed?tag=crypto&limit=5&page=1");
        assert.deepEqual(tagPage.posts, [], "tag mute is case-insensitive and hides all matching posts");
        assert.equal(tagPage.hasMore, false, "hasMore reflects the unmuted page, not the pre-filter SQL window");

        const secretPage = await feedGet("u-reader", "/api/feed?tag=secrettag&limit=5&page=1");
        assert.deepEqual(secretPage.posts.map((p) => p.id), ["secret-muted", "secret-other"], "author mutes must still spare secret posts (anti-oracle rule)");
        assertForeignKeysClean(sqlite);
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("featured feed fills short staff pages with unmuted trending backfills", { skip }, async () => {
    const { sqlite, now, context } = setup();
    try {
        for (let i = 0; i < 10; i++) {
            addBlog(sqlite, { id: `staff-${i}`, authorId: "u-muted", publishedAs: `org:${STAFF_ORG_ID}`, publishedAt: now - 60 - i, likeCount: 5 });
        }
        for (let i = 0; i < 12; i++) {
            addBlog(sqlite, { id: `trend-${i}`, authorId: "u-other", publishedAt: now - 200 - i, likeCount: 50 });
        }
        await mute("u-reader", { targetType: "author", targetId: "u-muted" });

        const page = await feedGet("u-reader", "/api/feed?filter=featured&limit=8&page=1");
        assert.equal(page.posts.length, 8, "featured feed backfills with unmuted stories instead of returning a stripped page");
        assert.ok(page.posts.every((p) => p.author_id !== "u-muted"), "muted author posts never leak through featured backfill");
        assertForeignKeysClean(sqlite);
    } finally {
        context.restore();
        sqlite.close();
    }
});
