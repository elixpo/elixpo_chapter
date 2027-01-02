import assert from "node:assert/strict";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import path from "node:path";
import test from "node:test";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { signSession } = await import("../lib/auth.js");
const { evaluateCreatorBadges } = await import("../lib/creatorBadges.js");
const { listPublicStories } = await import("../lib/publicDiscovery.js");
const { resolveAnalyticsScope } = await import("../lib/statsAnalytics.js");

let DatabaseSync;
try {
    ({ DatabaseSync } = await import("node:sqlite"));
} catch {}
const skip = !DatabaseSync && "node:sqlite is not available on this runtime";

const source = (relativePath) =>
    readFile(new URL(`../${relativePath}`, import.meta.url), "utf8");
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
    seed(sqlite);
    const db = sqliteD1(sqlite);
    const context = useRequestContext({ DB: db, KV: memoryKV() });
    return { sqlite, db, context };
}

function seed(sqlite) {
    const now = Math.floor(Date.now() / 1000);
    const trashedAt = now - 60;

    sqlite.exec(`
    INSERT INTO users (id, email, username, display_name, top_pick_ids)
    VALUES ('u-alice', 'alice@example.com', 'alice', 'Alice', '["b-live","b-trashed"]'),
           ('u-bob', 'bob@example.com', 'bob', 'Bob', '[]');

    INSERT INTO orgs (id, slug, name, owner_id, visibility)
    VALUES ('org-pub', 'acme', 'Acme', 'u-alice', 'public'),
           ('org-priv', 'secret-team', 'Secret Team', 'u-alice', 'private');

    INSERT INTO namespaces (name, owner_type, owner_id) VALUES
      ('alice', 'user', 'u-alice'),
      ('bob', 'user', 'u-bob'),
      ('acme', 'org', 'org-pub'),
      ('secret-team', 'org', 'org-priv');

    INSERT INTO collections (id, org_id, slug, name, created_by)
    VALUES ('col-pub', 'org-pub', 'stories', 'Stories', 'u-alice');

    INSERT INTO blogs
      (id, slug, title, author_id, published_as, status, published_at,
       like_count, view_count, deleted_at, secret, collection_id)
    VALUES
      ('b-live', 'live-post', 'Live Post', 'u-alice', 'personal', 'published', ${now - 3600}, 10, 100, NULL, 0, NULL),
      ('b-trashed', 'trashed-post', 'Trashed Post', 'u-alice', 'personal', 'published', ${now - 1800}, 9999, 9999, ${trashedAt}, 0, NULL),
      ('b-org-live', 'org-post', 'Org Post', 'u-alice', 'org:org-pub', 'published', ${now - 3600}, 5, 50, NULL, 0, 'col-pub'),
      ('b-org-trashed', 'org-trashed', 'Org Trashed', 'u-alice', 'org:org-pub', 'published', ${now - 1800}, 8888, 8888, ${trashedAt}, 0, 'col-pub'),
      ('b-org-priv', 'private-org-post', 'Private Org Post', 'u-alice', 'org:org-priv', 'published', ${now - 900}, 7777, 7777, NULL, 0, NULL),
      ('b-secret', 'secret-post', 'Secret Post', 'u-alice', 'personal', 'published', ${now - 7200}, 3, 30, NULL, 1, NULL),
      ('b-draft', 'draft-post', 'Draft Post', 'u-alice', 'personal', 'draft', ${now - 100}, 0, 0, NULL, 0, NULL);

    INSERT INTO blog_tags (blog_id, tag) VALUES
      ('b-live', 'writing'),
      ('b-trashed', 'trashed-tag'),
      ('b-org-live', 'writing'),
      ('b-org-trashed', 'writing'),
      ('b-org-priv', 'writing');

    INSERT INTO likes (blog_id, user_id) VALUES ('b-live', 'u-bob'), ('b-trashed', 'u-bob');
    INSERT INTO reposts (user_id, blog_id) VALUES ('u-bob', 'b-live'), ('u-bob', 'b-trashed');
    INSERT INTO comments (id, blog_id, user_id, content)
    VALUES ('c-live', 'b-live', 'u-bob', 'Nice'), ('c-trashed', 'b-trashed', 'u-bob', 'Old');

    INSERT INTO blog_views (blog_id, ip_hash, created_at)
    VALUES ('b-live', 'v-live', ${now - 100}), ('b-trashed', 'v-trashed', ${now - 100});
    INSERT INTO analytics_events (id, blog_id, visitor_hash, event_type, occurred_at, dedupe_key)
    VALUES ('ae-live', 'b-live', 'v-live', 'view', ${now - 100}, 'd-live'),
           ('ae-trashed', 'b-trashed', 'v-trashed', 'view', ${now - 100}, 'd-trashed');
  `);
    return now;
}

function request(url, method = "GET", body) {
    return new Request(`https://blogs.elixpo.com${url}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
    });
}

async function withSession(userId, callback) {
    process.env.SESSION_SECRET = "trashed-surfaces-test-secret";
    const cookie = await signSession({
        userId,
        sessionExpiresAt: Date.now() + 3600_000,
    });
    globalThis[COOKIES] = new Map([["lixblogs_session", { value: cookie }]]);
    try {
        return await callback();
    } finally {
        delete globalThis[COOKIES];
        delete process.env.SESSION_SECRET;
    }
}

async function json(response) {
    return response.json();
}

test(
    "public discovery excludes trashed posts from stories and total count",
    { skip },
    async () => {
        const { context } = setup();
        try {
            const result = await listPublicStories({ page: 1, pageSize: 24 });
            const ids = result.stories.map((story) => story.id);
            assert.ok(ids.includes("b-live"));
            assert.ok(ids.includes("b-org-live"));
            assert.ok(!ids.includes("b-trashed"));
            assert.ok(!ids.includes("b-org-trashed"));
            assert.ok(!ids.includes("b-org-priv"));
            assert.equal(result.total, ids.length);
        } finally {
            context.restore();
        }
    },
);

test(
    "short-link resolution still routes deleted rows to their noindex article URL",
    { skip },
    async () => {
        const { GET } = await import("../app/api/resolve/route.js");
        const { context } = setup();
        try {
            const trashed = await GET(request("/?name=b-trashed"));
            assert.equal(trashed.status, 200);
            assert.equal((await json(trashed)).location, "/alice/trashed-post");
            const orgTrashed = await GET(request("/?name=b-org-trashed"));
            assert.equal(orgTrashed.status, 200);
            assert.equal(
                (await json(orgTrashed)).location,
                "/acme/stories/org-trashed",
            );

            const live = await GET(request("/?name=b-live"));
            assert.equal(live.status, 200);
            assert.equal((await json(live)).location, "/alice/live-post");
        } finally {
            context.restore();
        }
    },
);

test(
    "article resolution preserves the noindex path while profile tag chips exclude deleted posts",
    { skip },
    async () => {
        const { GET } = await import("../app/api/resolve/route.js");
        const { context } = setup();
        try {
            const deletedRow = await GET(
                request("/?name=alice&slug=trashed-post"),
            );
            assert.equal(deletedRow.status, 200);
            assert.equal((await json(deletedRow)).blog.title, "Trashed Post");

            const live = await GET(request("/?name=alice&slug=live-post"));
            assert.equal(live.status, 200);
            assert.equal((await json(live)).blog.title, "Live Post");

            const profile = await json(await GET(request("/?name=alice")));
            const tags = profile.tags.map((t) => t.tag);
            assert.ok(tags.includes("writing"));
            assert.ok(!tags.includes("trashed-tag"));
        } finally {
            context.restore();
        }
    },
);

test(
    "org collection listing and org profile resolution exclude deleted posts",
    { skip },
    async () => {
        const { GET } = await import("../app/api/resolve/route.js");
        const { context } = setup();
        try {
            const liveArticle = await GET(
                request("/?name=acme&collection=stories&slug=org-post"),
            );
            assert.equal(liveArticle.status, 200);
            assert.equal((await json(liveArticle)).blog.title, "Org Post");

            const collection = await json(
                await GET(request("/?name=acme&collection=stories")),
            );
            assert.deepEqual(
                collection.blogs.map((b) => b.id),
                ["b-org-live"],
            );

            const orgProfile = await json(await GET(request("/?name=acme")));
            assert.deepEqual(
                orgProfile.blogs.map((b) => b.id),
                ["b-org-live"],
            );
        } finally {
            context.restore();
        }
    },
);

test(
    "trashed-status blogs are 404 from short links, articles and collection articles",
    { skip },
    async () => {
        const { GET } = await import("../app/api/resolve/route.js");
        const { sqlite, context } = setup();
        try {
            sqlite
                .prepare(
                    "UPDATE blogs SET status = 'trashed' WHERE deleted_at IS NOT NULL",
                )
                .run();
            for (const path of [
                "/?name=b-trashed",
                "/?name=alice&slug=trashed-post",
                "/?name=acme&slug=org-trashed",
                "/?name=acme&collection=stories&slug=org-trashed",
            ]) {
                const response = await GET(request(path));
                assert.equal(
                    response.status,
                    404,
                    `${path} must not serve a trashed blog`,
                );
            }
        } finally {
            context.restore();
        }
    },
);

test("author post listing excludes trashed posts", { skip }, async () => {
    const { GET } = await import("../app/api/users/[username]/posts/route.js");
    const { context } = setup();
    try {
        const response = await GET(request("/api/users/alice/posts"), {
            params: { username: "alice" },
        });
        assert.equal(response.status, 200);
        const ids = (await json(response)).posts.map((p) => p.id);
        assert.ok(ids.includes("b-live"));
        assert.ok(!ids.includes("b-trashed"));
        assert.ok(!ids.includes("b-org-trashed"));
    } finally {
        context.restore();
    }
});

test("liked-blog listing excludes trashed posts", { skip }, async () => {
    const { GET } = await import("../app/api/users/[username]/liked/route.js");
    const { context } = setup();
    try {
        const response = await GET(request("/api/users/bob/liked"), {
            params: { username: "bob" },
        });
        assert.equal(response.status, 200);
        const ids = (await json(response)).blogs.map((b) => b.id);
        assert.deepEqual(ids, ["b-live"]);
    } finally {
        context.restore();
    }
});

test("reshared blog listing excludes trashed posts", { skip }, async () => {
    const { GET } = await import("../app/api/blogs/list/route.js");
    const { context } = setup();
    try {
        await withSession("u-bob", async () => {
            const response = await GET(
                request("/api/blogs/list?filter=reshared"),
            );
            assert.equal(response.status, 200);
            const ids = (await json(response)).blogs.map((b) => b.id);
            assert.deepEqual(ids, ["b-live"]);
        });
    } finally {
        context.restore();
    }
});

test("profile top picks drop trashed blog IDs on save", { skip }, async () => {
    const { PUT } = await import("../app/api/users/me/route.js");
    const { sqlite, context } = setup();
    try {
        await withSession("u-alice", async () => {
            const response = await PUT(
                request("/api/users/me", "PUT", {
                    top_pick_ids: ["b-live", "b-trashed"],
                }),
            );
            assert.equal(response.status, 200);
        });
        const saved = JSON.parse(
            sqlite
                .prepare("SELECT top_pick_ids FROM users WHERE id = ?")
                .get("u-alice").top_pick_ids,
        );
        assert.deepEqual(saved, ["b-live"]);
    } finally {
        context.restore();
    }
});

test(
    "trending excludes trashed and private-org posts while preserving secret-author redaction",
    { skip },
    async () => {
        const { GET } = await import("../app/api/feed/trending/route.js");
        const { context } = setup();
        try {
            const response = await GET(request("/api/feed/trending"));
            assert.equal(response.status, 200);
            const posts = (await json(response)).posts;
            const ids = posts.map((p) => p.id);
            assert.ok(ids.includes("b-live"));
            assert.ok(ids.includes("b-org-live"));
            assert.ok(!ids.includes("b-trashed"));
            assert.ok(!ids.includes("b-org-trashed"));
            assert.ok(!ids.includes("b-org-priv"));
            const secretPost = posts.find((p) => p.id === "b-secret");
            assert.equal(secretPost?.author?.username ?? null, null);
        } finally {
            context.restore();
        }
    },
);

test(
    "creator badge metrics ignore trashed posts, tags, views, likes and comments",
    { skip },
    async () => {
        const { db, context } = setup();
        try {
            const { metrics } = await evaluateCreatorBadges(db, "u-alice");
            assert.equal(metrics.publishedStories, 3);
            assert.equal(metrics.distinctTopics, 1);
            assert.equal(metrics.uniqueReaders, 1);
        } finally {
            context.restore();
        }
    },
);

test(
    "analytics scope predicates exclude trashed posts for personal and org scopes",
    { skip },
    async () => {
        const { db, context } = setup();
        try {
            const personal = await resolveAnalyticsScope(
                db,
                "u-alice",
                "personal",
            );
            const org = await resolveAnalyticsScope(
                db,
                "u-alice",
                "org:org-pub",
            );
            const personalViews = await db
                .prepare(
                    `SELECT COUNT(*) c FROM blog_views bv JOIN blogs b ON b.id = bv.blog_id WHERE ${personal.predicate}`,
                )
                .bind(...personal.values)
                .first();
            const orgLikes = await db
                .prepare(
                    `SELECT COUNT(*) c FROM likes l JOIN blogs b ON b.id = l.blog_id WHERE ${org.predicate}`,
                )
                .bind(...org.values)
                .first();
            assert.equal(personalViews.c, 1);
            assert.equal(orgLikes.c, 0);
        } finally {
            context.restore();
        }
    },
);

test(
    "stats overview excludes trashed posts from counts and top-post rows",
    { skip },
    async () => {
        const { GET } = await import("../app/api/stats/overview/route.js");
        const { context } = setup();
        try {
            await withSession("u-alice", async () => {
                const response = await GET(
                    request("/api/stats/overview?range=30d"),
                );
                assert.equal(response.status, 200);
                const data = await json(response);
                assert.equal(data.totals.published, 2);
                const topIds = data.posts.map((p) => p.id);
                assert.ok(topIds.includes("b-live"));
                assert.ok(!topIds.includes("b-trashed"));
                assert.ok(!topIds.includes("b-org-trashed"));
                assert.equal(data.totals.views, 1);
            });
        } finally {
            context.restore();
        }
    },
);

test(
    "weekly digest email does not include trashed top posts",
    { skip },
    async () => {
        const { GET } = await import("../app/api/cron/weekly-digest/route.js");
        const { sqlite, context } = setup();
        const previousFetch = globalThis.fetch;
        const sentBodies = [];
        globalThis.fetch = async (_url, options) => {
            sentBodies.push(String(options?.body || ""));
            return new Response("ok", { status: 202 });
        };
        process.env.ENABLE_WEEKLY_DIGEST = "true";
        process.env.CRON_SECRET = "digest-test-secret";
        try {
            const response = await GET(
                new Request("https://blogs.elixpo.com/api/cron/weekly-digest", {
                    headers: { Authorization: "Bearer digest-test-secret" },
                }),
            );
            assert.equal(response.status, 200);
            assert.equal((await json(response)).picks, 3);
            assert.ok(sentBodies.length > 0);
            for (const body of sentBodies) {
                assert.ok(body.includes("Live Post"));
                assert.ok(!body.includes("Trashed Post"));
                assert.ok(!body.includes("trashed-post"));
            }

            sqlite
                .prepare("UPDATE blogs SET deleted_at = NULL WHERE id = ?")
                .run("b-trashed");
            sentBodies.length = 0;
            const restored = await GET(
                new Request("https://blogs.elixpo.com/api/cron/weekly-digest", {
                    headers: { Authorization: "Bearer digest-test-secret" },
                }),
            );
            assert.equal((await json(restored)).picks, 4);
            assert.ok(sentBodies.some((body) => body.includes("Trashed Post")));
        } finally {
            globalThis.fetch = previousFetch;
            delete process.env.ENABLE_WEEKLY_DIGEST;
            delete process.env.CRON_SECRET;
            context.restore();
        }
    },
);

test(
    "analytics event endpoint rejects trashed posts and records live ones",
    { skip },
    async () => {
        const { POST } = await import("../app/api/analytics/event/route.js");
        const { db, context } = setup();
        try {
            const event = (blogId) =>
                new Request("https://blogs.elixpo.com/api/analytics/event", {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        "cf-connecting-ip": "203.0.113.7",
                    },
                    body: JSON.stringify({
                        blogId,
                        eventType: "share",
                        method: "copy-link",
                    }),
                });

            const trashed = await POST(event("b-trashed"));
            assert.equal(trashed.status, 404);
            const countAfterTrashed = await db
                .prepare(
                    "SELECT COUNT(*) c FROM analytics_events WHERE blog_id = 'b-trashed' AND event_type = 'share'",
                )
                .first();
            assert.equal(countAfterTrashed.c, 0);

            const live = await POST(event("b-live"));
            assert.equal(live.status, 202);
            const countAfterLive = await db
                .prepare(
                    "SELECT COUNT(*) c FROM analytics_events WHERE blog_id = 'b-live' AND event_type = 'share'",
                )
                .first();
            assert.equal(countAfterLive.c, 1);
        } finally {
            context.restore();
        }
    },
);

test(
    "restoring a trashed post brings it back to public discovery and resolution",
    { skip },
    async () => {
        const { GET } = await import("../app/api/resolve/route.js");
        const { sqlite, context } = setup();
        try {
            sqlite
                .prepare(
                    "UPDATE blogs SET deleted_at = NULL, status = 'published' WHERE id = ?",
                )
                .run("b-trashed");
            const discovered = await listPublicStories({
                page: 1,
                pageSize: 24,
            });
            assert.ok(
                discovered.stories.some((story) => story.id === "b-trashed"),
            );
            const resolved = await GET(
                request("/?name=alice&slug=trashed-post"),
            );
            assert.equal(resolved.status, 200);
        } finally {
            context.restore();
        }
    },
);

test("remaining single-route SQL guards are present on trashed-blog checks", async () => {
    const files = [
        "app/api/analytics/event/route.js",
        "app/api/cron/weekly-digest/route.js",
        "app/api/stats/overview/route.js",
    ];
    for (const file of files) {
        const text = await source(file);
        assert.match(
            text,
            /deleted_at IS NULL/,
            `${file} must exclude trashed blogs`,
        );
    }

    const eventRoute = await source("app/api/analytics/event/route.js");
    assert.match(
        eventRoute,
        /SELECT 1 FROM blogs WHERE id = \? AND status = 'published' AND deleted_at IS NULL/,
    );

    const digestRoute = await source("app/api/cron/weekly-digest/route.js");
    assert.match(
        digestRoute,
        /b\.status = 'published' AND b\.deleted_at IS NULL AND b\.secret = 0/,
    );

    const commentsRoute = await source(
        "app/api/v1/blogs/[id]/comments/route.js",
    );
    assert.equal(
        (commentsRoute.match(/getInteractiveBlog\(/g) || []).length,
        2,
        "both v1 comments blog checks must go through the shared interactive-blog guard",
    );
    const interactionTarget = await source("lib/interactionTarget.js");
    assert.match(
        interactionTarget,
        /status IN \('published', 'unlisted'\)\s+AND b\.deleted_at IS NULL/,
        "the shared interactive-blog guard must exclude trashed blogs",
    );

    const resolveRoute = await source("app/api/resolve/route.js");
    assert.equal(
        (resolveRoute.match(/deleted_at IS NULL/g) || []).length,
        4,
        "every resolver listing/count query must exclude deleted rows while article metadata keeps the noindex path",
    );
});
