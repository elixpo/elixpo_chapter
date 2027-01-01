import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import test from "node:test";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { signSession } = await import("../lib/auth.js");

let DatabaseSync;
try {
    ({ DatabaseSync } = await import("node:sqlite"));
} catch {}
const skip = !DatabaseSync && "node:sqlite is not available on this runtime";

const COOKIES = Symbol.for("lixblogs.test.cookies");

function applyMigrations(sqlite) {
    sqlite.exec("PRAGMA foreign_keys = ON;");
    const dir = path.join(process.cwd(), "migrations");
    for (const file of fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".sql"))
        .sort()) {
        sqlite.exec(fs.readFileSync(path.join(dir, file), "utf8"));
    }
}

function setup() {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const now = Math.floor(Date.now() / 1000);
    sqlite.exec(`
    INSERT INTO users (id, email, username, display_name) VALUES
      ('u-alice', 'alice@example.com', 'alice', 'Alice'),
      ('u-bob', 'bob@example.com', 'bob', 'Bob');

    INSERT INTO orgs (id, slug, name, owner_id, visibility) VALUES
      ('org-pub', 'acme', 'Acme', 'u-alice', 'public'),
      ('org-priv', 'secret-team', 'Secret Team', 'u-alice', 'private');

    INSERT INTO blogs
      (id, slugid, slug, title, author_id, published_as, status, published_at,
       like_count, view_count, secret, deleted_at)
    VALUES
      ('b-live', 'b-live', 'live-post', 'Live Post', 'u-alice', 'personal', 'published', ${now - 3600}, 10, 100, 0, NULL),
      ('b-org-live', 'b-org-live', 'org-post', 'Org Post', 'u-alice', 'org:org-pub', 'published', ${now - 3500}, 20, 200, 0, NULL),
      ('b-org-priv', 'b-org-priv', 'private-org-post', 'Private Org Post', 'u-alice', 'org:org-priv', 'published', ${now - 100}, 9999, 9999, 0, NULL),
      ('b-secret', 'b-secret', 'secret-post', 'Secret Post', 'u-alice', 'personal', 'published', ${now - 7200}, 5, 50, 1, NULL);

    INSERT INTO blog_tags (blog_id, tag) VALUES
      ('b-live', 'writing'),
      ('b-org-live', 'writing'),
      ('b-org-priv', 'writing');

    INSERT INTO likes (blog_id, user_id) VALUES
      ('b-live', 'u-bob'),
      ('b-org-priv', 'u-bob');

    INSERT INTO follows (follower_id, following_id, following_type) VALUES
      ('u-bob', 'u-alice', 'user'),
      ('u-bob', 'org-priv', 'org');
  `);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

function request(url) {
    return new Request(`https://blogs.elixpo.com${url}`);
}

async function withSession(userId, callback) {
    process.env.SESSION_SECRET = "private-org-discovery-test-secret";
    const cookie = await signSession({
        userId,
        sessionExpiresAt: Date.now() + 3600_000,
    });
    const previous = globalThis[COOKIES];
    globalThis[COOKIES] = new Map([["lixblogs_session", { value: cookie }]]);
    try {
        return await callback();
    } finally {
        if (previous === undefined) delete globalThis[COOKIES];
        else globalThis[COOKIES] = previous;
        delete process.env.SESSION_SECRET;
    }
}

test(
    "anonymous home feed and tag feed exclude private-org posts",
    { skip },
    async () => {
        const { context } = setup();
        try {
            const { GET } = await import("../app/api/feed/route.js");

            const feed = await (
                await GET(request("/api/feed?limit=40"))
            ).json();
            const ids = feed.posts.map((p) => p.id);
            assert.ok(ids.includes("b-live"));
            assert.ok(ids.includes("b-org-live"));
            assert.ok(!ids.includes("b-org-priv"));

            const tagFeed = await (
                await GET(request("/api/feed?tag=writing&limit=40"))
            ).json();
            const tagIds = tagFeed.posts.map((p) => p.id);
            assert.ok(tagIds.includes("b-live"));
            assert.ok(tagIds.includes("b-org-live"));
            assert.ok(!tagIds.includes("b-org-priv"));
        } finally {
            context.restore();
        }
    },
);

test(
    "signed-in following feed excludes private-org posts even when the org is followed",
    { skip },
    async () => {
        const { context } = setup();
        try {
            const { GET } = await import("../app/api/feed/route.js");
            await withSession("u-bob", async () => {
                const response = await GET(
                    request("/api/feed?filter=following&limit=40"),
                );
                assert.equal(response.status, 200);
                const ids = (await response.json()).posts.map((p) => p.id);
                assert.ok(ids.includes("b-live"));
                assert.ok(ids.includes("b-org-live"));
                assert.ok(!ids.includes("b-org-priv"));
            });
        } finally {
            context.restore();
        }
    },
);

test(
    "recommendations exclude private-org posts from related, author and trending candidates",
    { skip },
    async () => {
        const { context } = setup();
        try {
            const { GET } = await import(
                "../app/api/blogs/[slugid]/recommendations/route.js"
            );
            const response = await GET(
                request("/api/blogs/b-live/recommendations"),
                { params: { slugid: "b-live" } },
            );
            assert.equal(response.status, 200);
            const ids = (await response.json()).posts.map((p) => p.id);
            assert.ok(ids.includes("b-org-live"));
            assert.ok(!ids.includes("b-org-priv"));
        } finally {
            context.restore();
        }
    },
);

test(
    "public profile posts and liked listings exclude private-org posts",
    { skip },
    async () => {
        const { context } = setup();
        try {
            const postsRoute = await import(
                "../app/api/users/[username]/posts/route.js"
            );
            const likedRoute = await import(
                "../app/api/users/[username]/liked/route.js"
            );

            const postsResponse = await postsRoute.GET(
                request("/api/users/alice/posts"),
                { params: { username: "alice" } },
            );
            assert.equal(postsResponse.status, 200);
            const postIds = (await postsResponse.json()).posts.map((p) => p.id);
            assert.ok(postIds.includes("b-live"));
            assert.ok(postIds.includes("b-org-live"));
            assert.ok(!postIds.includes("b-org-priv"));

            const likedResponse = await likedRoute.GET(
                request("/api/users/bob/liked"),
                { params: { username: "bob" } },
            );
            assert.equal(likedResponse.status, 200);
            const likedIds = (await likedResponse.json()).blogs.map(
                (b) => b.id,
            );
            assert.deepEqual(likedIds, ["b-live"]);
        } finally {
            context.restore();
        }
    },
);

test(
    "popular tag counts match the tag page and exclude private-org posts",
    { skip },
    async () => {
        const { context } = setup();
        try {
            const { GET } = await import("../app/api/tags/popular/route.js");
            const response = await GET(request("/api/tags/popular?limit=10"));
            assert.equal(response.status, 200);
            const tags = (await response.json()).tags;
            const writing = tags.find((t) => t.tag === "writing");
            assert.equal(writing.count, 2);
        } finally {
            context.restore();
        }
    },
);
