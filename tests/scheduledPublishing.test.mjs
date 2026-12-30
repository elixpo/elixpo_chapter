import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import test from "node:test";
import ts from "typescript";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { signSession } = await import("../lib/auth.js");
const { fetchPublicSitemapRows } = await import("../lib/sitemapData.js");

let DatabaseSync;
try {
    ({ DatabaseSync } = await import("node:sqlite"));
} catch {}
const skip = !DatabaseSync && "node:sqlite is not available on this runtime";

const COOKIES = Symbol.for("lixblogs.test.cookies");
const NOW = 1_800_000_000;

const { GET: publishCronGET } = await import("../app/api/cron/scheduled-posts/route.js").then(
    (m) => ({ GET: m.GET }),
    () => ({ GET: null }),
);

async function routes() {
    const [publish, list, manage, draft, blogDelete, resolve, search, feed, rss, userPosts] = await Promise.all([
        import("../app/api/blogs/publish/route.js"),
        import("../app/api/blogs/list/route.js"),
        import("../app/api/blogs/[slugid]/manage/route.js"),
        import("../app/api/blogs/draft/route.js"),
        import("../app/api/blogs/[slugid]/route.js"),
        import("../app/api/resolve/route.js"),
        import("../app/api/search/route.js"),
        import("../app/api/feed/route.js"),
        import("../app/feed.xml/route.js"),
        import("../app/api/users/[username]/posts/route.js"),
    ]);
    return {
        publish: publish.POST,
        list: list.GET,
        manage: manage.PATCH,
        draftGet: draft.GET,
        draftPost: draft.POST,
        blogDelete: blogDelete.DELETE,
        resolve: resolve.GET,
        search: search.GET,
        feed: feed.GET,
        rss: rss.GET,
        userPosts: userPosts.GET,
    };
}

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
    sqlite.exec(`
        INSERT INTO users (id, email, username, display_name, tier) VALUES
            ('u-author', 'author@example.com', 'author', 'Author', 'pro'),
            ('u-other', 'other@example.com', 'other', 'Other', 'free'),
            ('u-editor', 'editor@example.com', 'editor', 'Editor', 'free'),
            ('u-viewer', 'viewer@example.com', 'viewer', 'Viewer', 'free'),
            ('u-collab', 'collab@example.com', 'collab', 'Collab', 'free'),
            ('u-disabled', 'disabled@example.com', 'disabledwriter', 'Disabled Writer', 'free'),
            ('u-removed', 'removed@example.com', 'removedwriter', 'Removed Writer', 'free');

        UPDATE users SET account_status = 'disabled' WHERE id = 'u-disabled';
        UPDATE users SET account_status = 'removed' WHERE id = 'u-removed';

        INSERT INTO namespaces (name, owner_type, owner_id) VALUES
            ('author', 'user', 'u-author'),
            ('other', 'user', 'u-other'),
            ('puborg', 'org', 'o-pub');

        INSERT INTO orgs (id, slug, name, owner_id, visibility) VALUES
            ('o-pub', 'puborg', 'Pub Org', 'u-author', 'public');

        INSERT INTO org_members (org_id, user_id, role) VALUES
            ('o-pub', 'u-author', 'admin'),
            ('o-pub', 'u-editor', 'write'),
            ('o-pub', 'u-viewer', 'viewer');

        INSERT INTO blogs (id, slugid, slug, title, content, author_id, published_as, status, secret, read_time_minutes, created_at, updated_at, published_at)
        VALUES ('b-live', 'b-live', 'already-live-story', 'Already Live Story', 'content', 'u-author', 'personal', 'published', 0, 3, ${NOW - 500}, ${NOW - 500}, ${NOW - 500});
    `);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

async function withSession(userId, callback) {
    process.env.SESSION_SECRET = "scheduled-publishing-test-secret";
    const cookie = await signSession({
        userId,
        sessionExpiresAt: Date.now() + 3600_000,
    });
    const previousCookies = globalThis[COOKIES];
    globalThis[COOKIES] = new Map([["lixblogs_session", { value: cookie }]]);
    try {
        return await callback();
    } finally {
        if (previousCookies === undefined) delete globalThis[COOKIES];
        else globalThis[COOKIES] = previousCookies;
        delete process.env.SESSION_SECRET;
    }
}

function withFetchStub(t) {
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, init = {}) => {
        calls.push({ url: String(url), method: init?.method || "GET", body: init?.body });
        return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
        });
    });
    process.env.ELIXPOO_GH_TOKEN = "test-gh-token";
    t.after(() => {
        delete process.env.ELIXPOO_GH_TOKEN;
        delete process.env.CRON_SECRET;
    });
    return calls;
}

function freezeClock(t, seconds = NOW) {
    return t.mock.method(Date, "now", () => seconds * 1000);
}

function blocks(text) {
    return [{ id: "p1", type: "paragraph", content: [{ type: "text", text }] }];
}

const GOOD_BODY = "Building a reliable publishing pipeline takes careful thought about queues retries and observability so every story goes live right on time.";

function schedulePayload(overrides = {}) {
    return {
        slugid: "b-sched-1",
        title: "Quarterly Platform Launch",
        subtitle: "What ships next for writers",
        tags: ["launch", "product"],
        publishAs: "personal",
        editorContent: blocks(GOOD_BODY),
        status: "scheduled",
        scheduledAt: NOW + 3600,
        ...overrides,
    };
}

function jsonRequest(url, method, body) {
    return new Request(`https://blogs.elixpo.com${url}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
}

function getRequest(url) {
    return new Request(`https://blogs.elixpo.com${url}`);
}

async function cronGet(secret) {
    assert.equal(typeof publishCronGET, "function", "scheduled-posts cron route must exist");
    const headers = secret !== undefined ? { Authorization: `Bearer ${secret}` } : {};
    return publishCronGET(new Request("https://blogs.elixpo.com/api/cron/scheduled-posts", { headers }));
}

async function getBlog(sqlite, id) {
    return sqlite.prepare("SELECT * FROM blogs WHERE id = ?").get(id) || null;
}

test("migration adds scheduled_at and due-index without breaking existing schema", { skip }, async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const columns = sqlite.prepare("PRAGMA table_info(blogs)").all().map((c) => c.name);
    assert.ok(columns.includes("scheduled_at"), "blogs.scheduled_at column must exist");
    const indexes = sqlite.prepare("PRAGMA index_list(blogs)").all();
    assert.ok(indexes.some((idx) => idx.name === "idx_blogs_status_scheduled_at"), "scheduled due index must exist");
});

test("parseScheduledAt accepts ISO, epoch seconds and epoch ms and enforces bounds", async () => {
    const { parseScheduledAt, MIN_SCHEDULE_LEAD_SECONDS, MAX_SCHEDULE_HORIZON_SECONDS } = await import("../lib/scheduledPosts.js");
    const base = NOW;
    assert.deepEqual(parseScheduledAt(base + 3600, base), { ok: true, scheduledAt: base + 3600 });
    assert.deepEqual(parseScheduledAt((base + 3600) * 1000, base), { ok: true, scheduledAt: base + 3600 });
    assert.deepEqual(parseScheduledAt(new Date((base + 3600) * 1000).toISOString(), base), { ok: true, scheduledAt: base + 3600 });
    assert.equal(parseScheduledAt(base + MIN_SCHEDULE_LEAD_SECONDS, base).ok, true);
    assert.equal(parseScheduledAt(base + MIN_SCHEDULE_LEAD_SECONDS - 1, base).ok, false);
    assert.equal(parseScheduledAt(base + MAX_SCHEDULE_HORIZON_SECONDS, base).ok, true);
    assert.equal(parseScheduledAt(base + MAX_SCHEDULE_HORIZON_SECONDS + 1, base).ok, false);
    for (const bad of [undefined, null, "", "not-a-date", "   ", NaN, Infinity, -Infinity, true, false, {}, [], [base + 3600], base - 10, 0, -5]) {
        assert.equal(parseScheduledAt(bad, base).ok, false, `expected rejection for ${JSON.stringify(bad)}`);
    }
});

test("scheduling validates auth, timestamp bounds, and publish content bar", { skip }, async (t) => {
    freezeClock(t);
    const calls = withFetchStub(t);
    const { publish, list } = await routes();
    const { sqlite, context } = setup();
    try {
        const anon = await publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload()));
        assert.equal(anon.status, 401);
        const anonList = await list(getRequest("/api/blogs/list?status=scheduled"));
        assert.equal(anonList.status, 401);

        await withSession("u-author", async () => {
            for (const bad of [undefined, null, "nope", NOW - 100, NOW + 30, NOW + 2 * 86400 * 365]) {
                const res = await publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({ scheduledAt: bad })));
                assert.equal(res.status, 400, `expected 400 for scheduledAt=${String(bad)}`);
            }
            const shortContent = await publish(
                jsonRequest("/api/blogs/publish", "POST", schedulePayload({ editorContent: blocks("too few words here") })),
            );
            assert.equal(shortContent.status, 400);

            const missingTitle = await publish(
                jsonRequest("/api/blogs/publish", "POST", schedulePayload({ title: "   " })),
            );
            assert.equal(missingTitle.status, 400);

            const badStatus = await publish(
                jsonRequest("/api/blogs/publish", "POST", schedulePayload({ status: "scheduled-ish" })),
            );
            assert.equal(badStatus.status, 400);
        });

        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM blogs WHERE id = 'b-sched-1'").get().n, 0);
        assert.equal(calls.filter((c) => c.url.includes("api.github.com")).length, 0);
    } finally {
        context.restore();
    }
});

test("scheduled story is private everywhere, reserves slug, and appears in Scheduled list", { skip }, async (t) => {
    freezeClock(t);
    const calls = withFetchStub(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        await withSession("u-author", async () => {
            const res = await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload()));
            assert.equal(res.status, 200);
            const body = await res.json();
            assert.equal(body.ok, true);
            assert.equal(body.status, "scheduled");
            assert.equal(body.scheduledAt, NOW + 3600);

            const row = await getBlog(sqlite, "b-sched-1");
            assert.equal(row.status, "scheduled");
            assert.equal(row.scheduled_at, NOW + 3600);
            assert.equal(row.published_at, null);
            assert.equal(row.slug, "quarterly-platform-launch");
            assert.equal(row.moderation_status, null);

            assert.equal(
                sqlite.prepare("SELECT COUNT(*) AS n FROM blog_versions WHERE blog_id = 'b-sched-1' AND label = 'published'").get().n,
                0,
                "scheduling must not snapshot a published version",
            );
            assert.equal(
                sqlite.prepare("SELECT COUNT(*) AS n FROM activation_events WHERE user_id = 'u-author' AND milestone = 'first_publication'").get().n,
                0,
            );
            assert.equal(calls.filter((c) => c.url.includes("indexnow") || c.url.includes("appspot") || c.url.includes("api.github.com")).length, 0);

            const scheduledList = await (await r.list(getRequest("/api/blogs/list?status=scheduled"))).json();
            assert.equal(scheduledList.blogs.length, 1);
            assert.equal(scheduledList.blogs[0].id, "b-sched-1");
            assert.equal(scheduledList.blogs[0].scheduled_at, NOW + 3600);

            const draftsList = await (await r.list(getRequest("/api/blogs/list?status=draft"))).json();
            assert.equal(draftsList.blogs.some((b) => b.id === "b-sched-1"), false);
            const publishedList = await (await r.list(getRequest("/api/blogs/list?status=published"))).json();
            assert.equal(publishedList.blogs.some((b) => b.id === "b-sched-1"), false);

            const draftGet = await r.draftGet(getRequest("/api/blogs/draft?slugid=b-sched-1"));
            assert.equal(draftGet.status, 200);
            const draftData = await draftGet.json();
            assert.equal(draftData.blog.status, "scheduled");
            assert.equal(draftData.blog.scheduled_at, NOW + 3600);
        });

        assert.equal((await r.resolve(getRequest("/api/resolve?name=author&slug=quarterly-platform-launch"))).status, 404);
        assert.equal((await r.resolve(getRequest("/api/resolve?name=b-sched-1"))).status, 404);

        const search = await (await r.search(getRequest("/api/search?q=Quarterly&scope=blogs"))).json();
        assert.equal(search.blogs.some((b) => b.slugid === "b-sched-1"), false);

        const feed = await (await r.feed(getRequest("/api/feed?limit=40"))).json();
        assert.equal(feed.posts.some((p) => p.id === "b-sched-1" || p.slugid === "b-sched-1" || p.slug === "quarterly-platform-launch"), false);

        const rssText = await (await r.rss(getRequest("/feed.xml"))).text();
        assert.equal(rssText.includes("Quarterly Platform Launch"), false);

        const userPosts = await (
            await r.userPosts(getRequest("/api/users/author/posts"), { params: Promise.resolve({ username: "author" }) })
        ).json();
        assert.equal(userPosts.posts.some((p) => p.id === "b-sched-1"), false);

        const sitemap = await fetchPublicSitemapRows(sqliteD1(sqlite));
        assert.equal(sitemap.blogs.some((b) => b.slug === "quarterly-platform-launch"), false);

        await withSession("u-author", async () => {
            const secondSameTitle = await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-author-same-title",
                scheduledAt: NOW + 7200,
            })));
            assert.equal(secondSameTitle.status, 200);
            const secondBody = await secondSameTitle.json();
            assert.notEqual(secondBody.slug, "quarterly-platform-launch", "same author cannot reuse a scheduled post's slug");
        });
        assert.throws(
            () => sqlite.prepare("INSERT INTO blogs (id, slug, title, author_id) VALUES ('b-slug-clash', 'quarterly-platform-launch', 'Clash', 'u-other')").run(),
            /UNIQUE constraint failed/,
        );
    } finally {
        context.restore();
    }
});

test("permissions: strangers and viewers cannot schedule or manage, editors and org writers can schedule", { skip }, async (t) => {
    freezeClock(t);
    withFetchStub(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        await withSession("u-author", async () => {
            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({ slugid: "b-own" })));
        });

        await withSession("u-other", async () => {
            const steal = await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-own",
                scheduledAt: NOW + 7200,
                publishAs: "personal",
            })));
            assert.equal(steal.status, 403);

            const publishNow = await r.manage(jsonRequest("/api/blogs/b-own/manage", "PATCH", { action: "publish" }), { params: Promise.resolve({ slugid: "b-own" }) });
            assert.equal(publishNow.status, 403);
            const unschedule = await r.manage(jsonRequest("/api/blogs/b-own/manage", "PATCH", { action: "unschedule" }), { params: Promise.resolve({ slugid: "b-own" }) });
            assert.equal(unschedule.status, 403);

            const strangerOrgCreate = await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-other-org",
                title: "Stranger Org Schedule Attempt",
                publishAs: "org:o-pub",
            })));
            assert.equal(strangerOrgCreate.status, 403);
        });

        assert.equal((await getBlog(sqlite, "b-own")).scheduled_at, NOW + 3600);

        await withSession("u-viewer", async () => {
            const orgSched = await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-org-viewer",
                title: "Org Viewer Schedule Attempt",
                publishAs: "org:o-pub",
            })));
            assert.equal(orgSched.status, 403);
        });

        await withSession("u-editor", async () => {
            const orgSched = await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-org-editor",
                title: "Org Editorial Launch Schedule",
                publishAs: "org:o-pub",
            })));
            assert.equal(orgSched.status, 200);
        });

        await withSession("u-author", async () => {
            sqlite.prepare("INSERT INTO blog_co_authors (blog_id, user_id, role, status) VALUES ('b-own', 'u-editor', 'editor', 'accepted')").run();
        });
        await withSession("u-editor", async () => {
            const coEditorReschedule = await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-own",
                scheduledAt: NOW + 5400,
            })));
            assert.equal(coEditorReschedule.status, 200);
        });
        assert.equal((await getBlog(sqlite, "b-own")).scheduled_at, NOW + 5400);

        await withSession("u-other", async () => {
            const orgViewerManage = await r.manage(jsonRequest("/api/blogs/b-own/manage", "PATCH", { action: "publish" }), { params: Promise.resolve({ slugid: "b-own" }) });
            assert.equal(orgViewerManage.status, 403);
        });
    } finally {
        context.restore();
    }
});

test("cron endpoint fails closed without secret or wrong bearer", { skip }, async (t) => {
    freezeClock(t);
    withFetchStub(t);
    const { context } = setup();
    try {
        delete process.env.CRON_SECRET;
        assert.equal((await cronGet()).status, 401);
        assert.equal((await cronGet("anything")).status, 401);

        process.env.CRON_SECRET = "super-secret-cron";
        assert.equal((await cronGet()).status, 401);
        assert.equal((await cronGet("wrong-secret")).status, 401);

        process.env.CRON_SECRET = "";
        assert.equal((await cronGet("")).status, 401);
    } finally {
        context.restore();
        delete process.env.CRON_SECRET;
    }
});

test("cron publishes only due active-author posts with full publish side effects and no future leaks", { skip }, async (t) => {
    freezeClock(t);
    const calls = withFetchStub(t);
    process.env.CRON_SECRET = "cron-secret-value";
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        await withSession("u-author", async () => {
            assert.equal((await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-due-1",
                title: "Due Morning Launch",
                scheduledAt: NOW + 600,
            })))).status, 200);
            assert.equal((await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-due-exact",
                title: "Exactly Now Story",
                scheduledAt: NOW + 700,
            })))).status, 200);
            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-future",
                title: "Future Scheduled Story",
                scheduledAt: NOW + 3600,
            })));
        });

        sqlite.exec(`
            UPDATE blogs SET scheduled_at = ${NOW - 120} WHERE id = 'b-due-1';
            UPDATE blogs SET scheduled_at = ${NOW} WHERE id = 'b-due-exact';
            INSERT INTO blog_co_authors (blog_id, user_id, role, status) VALUES ('b-due-1', 'u-collab', 'viewer', 'pending');
            INSERT INTO blogs (id, slug, title, content, author_id, published_as, status, scheduled_at, created_at, updated_at)
            VALUES
                ('b-trashed', 'trashed-scheduled', 'Trashed Scheduled', 'x', 'u-author', 'personal', 'scheduled', ${NOW - 50}, ${NOW - 500}, ${NOW - 100}),
                ('b-disabled', 'disabled-author-post', 'Disabled Author Post', 'x', 'u-disabled', 'personal', 'scheduled', ${NOW - 50}, ${NOW - 500}, ${NOW - 100}),
                ('b-removed', 'removed-author-post', 'Removed Author Post', 'x', 'u-removed', 'personal', 'scheduled', ${NOW - 50}, ${NOW - 500}, ${NOW - 100});
            UPDATE blogs SET deleted_at = ${NOW - 100}, pre_delete_status = 'scheduled' WHERE id = 'b-trashed';
        `);

        const beforeCronIndexNow = calls.filter((c) => c.url.includes("indexnow")).length;
        const res = await cronGet("cron-secret-value");
        assert.equal(res.status, 200);
        const result = await res.json();
        assert.equal(result.ok, true);
        assert.equal(result.published, 2);
        assert.ok(result.skipped >= 2, "disabled and removed author posts should be counted as skipped");
        assert.deepEqual([...result.ids].sort(), ["b-due-1", "b-due-exact"]);

        const due1 = await getBlog(sqlite, "b-due-1");
        assert.equal(due1.status, "published");
        assert.equal(due1.published_at, NOW);
        assert.equal(due1.scheduled_at, null);
        assert.equal(due1.moderation_status, "Pending");
        assert.equal(due1.slug, "due-morning-launch");

        assert.equal((await getBlog(sqlite, "b-due-exact")).status, "published");
        assert.equal((await getBlog(sqlite, "b-future")).status, "scheduled");
        assert.equal((await getBlog(sqlite, "b-future")).scheduled_at, NOW + 3600);
        assert.equal((await getBlog(sqlite, "b-trashed")).status, "scheduled");
        assert.equal((await getBlog(sqlite, "b-disabled")).status, "scheduled");
        assert.equal((await getBlog(sqlite, "b-removed")).status, "scheduled");

        assert.equal(
            sqlite.prepare("SELECT COUNT(*) AS n FROM blog_versions WHERE blog_id = 'b-due-1' AND label = 'published'").get().n,
            1,
        );
        assert.equal(
            sqlite.prepare("SELECT COUNT(*) AS n FROM activation_events WHERE user_id = 'u-author' AND milestone = 'first_publication'").get().n,
            1,
        );
        assert.equal(
            sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = 'u-collab' AND type = 'blog_invite' AND target_id = 'b-due-1'").get().n,
            1,
            "pending collaborator should be notified once on real publish",
        );
        assert.ok(calls.filter((c) => c.url.includes("indexnow")).length > beforeCronIndexNow);
        assert.ok(calls.some((c) => c.url === "https://api.github.com/repos/elixpo/blogs.elixpo/dispatches"));

        assert.equal((await r.resolve(getRequest("/api/resolve?name=author&slug=due-morning-launch"))).status, 200);
        assert.equal((await r.resolve(getRequest("/api/resolve?name=author&slug=future-scheduled-story"))).status, 404);
        const rssText = await (await r.rss(getRequest("/feed.xml"))).text();
        assert.equal(rssText.includes("Due Morning Launch"), true);
        assert.equal(rssText.includes("Future Scheduled Story"), false);

        const second = await cronGet("cron-secret-value");
        const secondBody = await second.json();
        assert.equal(secondBody.published, 0, "second cron tick must not republish already-live posts");
        assert.equal(
            sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = 'u-collab' AND type = 'blog_invite' AND target_id = 'b-due-1'").get().n,
            1,
        );
    } finally {
        context.restore();
    }
});

test("overlapping publish race claims a scheduled post at most once", { skip }, async (t) => {
    freezeClock(t);
    withFetchStub(t);
    process.env.CRON_SECRET = "cron-secret-value";
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        await withSession("u-author", async () => {
            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-race",
                title: "Race Condition Launch",
                scheduledAt: NOW + 3600,
            })));
        });
        sqlite.exec("INSERT INTO blog_co_authors (blog_id, user_id, role, status) VALUES ('b-race', 'u-collab', 'viewer', 'pending')");

        const { publishDueScheduledPosts, publishScheduledBlog } = await import("../lib/scheduledPosts.js");
        const innerDb = sqliteD1(sqlite);
        const racingDb = {
            prepare(sql) {
                let active = innerDb.prepare(sql);
                const wrapped = {
                    bind(...params) {
                        active = innerDb.prepare(sql).bind(...params);
                        return wrapped;
                    },
                    async all() {
                        const out = await active.all();
                        if (sql.includes("FROM blogs") && sql.includes("scheduled_at <= ?")) {
                            const winner = await publishScheduledBlog(innerDb, "b-race", { now: NOW + 3600 });
                            assert.equal(winner.published, true);
                        }
                        return out;
                    },
                    async first() {
                        return active.first();
                    },
                    async run() {
                        return active.run();
                    },
                };
                return wrapped;
            },
            async batch(stmts) {
                return innerDb.batch(stmts);
            },
        };

        const outcome = await publishDueScheduledPosts(racingDb, { now: NOW + 3600 });
        assert.equal(outcome.published, 0, "cron sweep that lost the atomic claim must report zero published");
        const row = await getBlog(sqlite, "b-race");
        assert.equal(row.status, "published");
        assert.equal(
            sqlite.prepare("SELECT COUNT(*) AS n FROM blog_versions WHERE blog_id = 'b-race' AND label = 'published'").get().n,
            1,
        );
        assert.equal(
            sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = 'u-collab' AND type = 'blog_invite' AND target_id = 'b-race'").get().n,
            1,
        );

        const lateManual = await publishScheduledBlog(sqliteD1(sqlite), "b-race", { now: NOW + 3601 });
        assert.equal(lateManual.published, false);
    } finally {
        context.restore();
    }
});

test("owner can publish now, unschedule to draft, reschedule, and delete scheduled posts", { skip }, async (t) => {
    const clock = freezeClock(t);
    const calls = withFetchStub(t);
    process.env.CRON_SECRET = "cron-secret-value";
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        await withSession("u-author", async () => {
            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({ slugid: "b-manual" })));
            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-unsched",
                title: "Unschedule Me Story",
                scheduledAt: NOW + 2000,
            })));
            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-delete",
                title: "Delete Me Scheduled",
                scheduledAt: NOW + 3000,
            })));
        });

        const manualRes = await withSession("u-author", () =>
            r.manage(jsonRequest("/api/blogs/b-manual/manage", "PATCH", { action: "publish" }), { params: Promise.resolve({ slugid: "b-manual" }) }),
        );
        assert.equal(manualRes.status, 200);
        const manualBody = await manualRes.json();
        assert.equal(manualBody.status, "published");
        let row = await getBlog(sqlite, "b-manual");
        assert.equal(row.status, "published");
        assert.equal(row.published_at, NOW);
        assert.equal(row.scheduled_at, null);
        assert.equal(row.moderation_status, "Pending");
        assert.ok(calls.some((c) => c.url.includes("indexnow")), "manual publish now should notify search discovery");

        const repeatPublishNow = await withSession("u-author", () =>
            r.manage(jsonRequest("/api/blogs/b-manual/manage", "PATCH", { action: "publish" }), { params: Promise.resolve({ slugid: "b-manual" }) }),
        );
        assert.equal(repeatPublishNow.status, 409);

        const unschedRes = await withSession("u-author", () =>
            r.manage(jsonRequest("/api/blogs/b-unsched/manage", "PATCH", { action: "unschedule" }), { params: Promise.resolve({ slugid: "b-unsched" }) }),
        );
        assert.equal(unschedRes.status, 200);
        row = await getBlog(sqlite, "b-unsched");
        assert.equal(row.status, "draft");
        assert.equal(row.scheduled_at, null);

        clock.mock.mockImplementation(() => (NOW + 10000) * 1000);
        const sweep = await cronGet("cron-secret-value");
        const sweepBody = await sweep.json();
        assert.equal(sweepBody.ids.includes("b-unsched"), false, "unscheduled post must not publish later");
        assert.equal((await getBlog(sqlite, "b-unsched")).status, "draft");

        await withSession("u-author", async () => {
            const delRes = await r.blogDelete(getRequest("/api/blogs/b-delete"), { params: Promise.resolve({ slugid: "b-delete" }) });
            assert.equal(delRes.status, 200);
            assert.equal(await getBlog(sqlite, "b-delete"), null);
        });
    } finally {
        context.restore();
    }
});

test("direct publish, save-draft, and secret toggles on a scheduled post behave like pre-publication drafts", { skip }, async (t) => {
    freezeClock(t);
    withFetchStub(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        await withSession("u-author", async () => {
            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-states",
                secret: false,
            })));

            const autosave = await r.draftPost(jsonRequest("/api/blogs/draft", "POST", {
                slugid: "b-states",
                title: "Quarterly Platform Launch",
                subtitle: "Updated subtitle",
                tags: ["launch"],
                editorContent: blocks(GOOD_BODY + " Fresh edit."),
                secret: true,
            }));
            assert.equal(autosave.status, 200);
            let row = await getBlog(sqlite, "b-states");
            assert.equal(row.status, "scheduled", "draft autosave must not publish or unschedule a scheduled post");
            assert.equal(row.scheduled_at, NOW + 3600);
            assert.equal(row.secret, 1, "secret stays toggleable while scheduled and never public");

            const secretOff = await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-states",
                secret: false,
                scheduledAt: NOW + 7200,
            })));
            assert.equal(secretOff.status, 200);
            row = await getBlog(sqlite, "b-states");
            assert.equal(row.secret, 0);
            assert.equal(row.scheduled_at, NOW + 7200);

            const toDraft = await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-states",
                status: "draft",
                scheduledAt: undefined,
            })));
            assert.equal(toDraft.status, 200);
            row = await getBlog(sqlite, "b-states");
            assert.equal(row.status, "draft");
            assert.equal(row.scheduled_at, null);

            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-states",
                scheduledAt: NOW + 9000,
            })));
            const publishNow = await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-states",
                status: "published",
                scheduledAt: undefined,
            })));
            assert.equal(publishNow.status, 200);
            row = await getBlog(sqlite, "b-states");
            assert.equal(row.status, "published");
            assert.equal(row.scheduled_at, null);
            assert.equal(row.published_at, NOW, "first publish from scheduled sets published_at");

            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-review-guard",
                scheduledAt: NOW + 5000,
            })));
            sqlite.prepare("UPDATE blogs SET status = 'under_review' WHERE id = 'b-review-guard'").run();
            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-review-guard",
                scheduledAt: NOW + 6000,
            })));
            row = await getBlog(sqlite, "b-review-guard");
            assert.equal(row.status, "under_review", "moderation-hidden posts must not bypass review via scheduling");
            assert.equal(row.scheduled_at, null);
        });
    } finally {
        context.restore();
    }
});

test("manage unlist/archive clears scheduled_at so archived posts never fire", { skip }, async (t) => {
    freezeClock(t);
    withFetchStub(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        await withSession("u-author", async () => {
            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({ slugid: "b-arch" })));
            const arch = await r.manage(jsonRequest("/api/blogs/b-arch/manage", "PATCH", { action: "archive" }), { params: Promise.resolve({ slugid: "b-arch" }) });
            assert.equal(arch.status, 200);
            const row = await getBlog(sqlite, "b-arch");
            assert.equal(row.status, "archived");
            assert.equal(row.scheduled_at, null);

            const ownerList = await (await r.list(getRequest("/api/blogs/list?status=scheduled"))).json();
            assert.equal(ownerList.blogs.length, 0);
        });
    } finally {
        context.restore();
    }
});

test("stories list orders scheduled posts by soonest scheduled_at first and UI wires Scheduled tab and editor schedule modal", { skip }, async (t) => {
    freezeClock(t);
    withFetchStub(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        await withSession("u-author", async () => {
            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({ slugid: "b-late", title: "Late Post", scheduledAt: NOW + 9000 })));
            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({ slugid: "b-soon", title: "Soon Post", scheduledAt: NOW + 600 })));
            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({ slugid: "b-mid", title: "Mid Post", scheduledAt: NOW + 3000 })));
            const listed = await (await r.list(getRequest("/api/blogs/list?status=scheduled"))).json();
            assert.deepEqual(listed.blogs.map((b) => b.id), ["b-soon", "b-mid", "b-late"]);
        });
    } finally {
        context.restore();
    }

    const storiesSource = fs.readFileSync(path.join(process.cwd(), "src/views/StoriesPage.jsx"), "utf8");
    assert.match(storiesSource, /Scheduled/);
    assert.match(storiesSource, /status=scheduled/);
    assert.match(storiesSource, /\/api\/blogs\/\$\{story\.id\}\/manage/);
    assert.match(storiesSource, /onManage\?\.\(story, ['"]publish['"]\)/);
    assert.match(storiesSource, /onManage\?\.\(story, ['"]unschedule['"]\)/);
    assert.match(storiesSource, /scheduled_at/);

    const writeSource = fs.readFileSync(path.join(process.cwd(), "src/views/WritePage.jsx"), "utf8");
    assert.match(writeSource, /status:\s*["']scheduled["']|["']scheduled["']/);
    assert.match(writeSource, /scheduledAt/);
    assert.match(writeSource, /datetime-local/);
    assert.match(writeSource, /tab=scheduled/);

    for (const rel of ["src/views/StoriesPage.jsx", "src/views/WritePage.jsx"]) {
        const filePath = path.join(process.cwd(), rel);
        const source = fs.readFileSync(filePath, "utf8");
        const out = ts.transpileModule(source, {
            fileName: filePath,
            reportDiagnostics: true,
            compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        });
        const errors = (out.diagnostics || []).filter((d) => d.category === ts.DiagnosticCategory.Error);
        assert.deepEqual(errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, "\n")), [], `${rel} must compile without syntax errors`);
    }
});

test("v1 API lists scheduled posts with scheduledAt and unpublish clears the schedule", { skip }, async (t) => {
    freezeClock(t);
    withFetchStub(t);
    const r = await routes();
    const { GET: v1List } = await import("../app/api/v1/blogs/route.js");
    const { POST: v1Unpublish } = await import("../app/api/v1/blogs/[id]/unpublish/route.js");
    const { sqlite, context } = setup();
    try {
        const token = `lix_pat_scheduled_publishing_${"a".repeat(24)}`;
        sqlite.prepare(`
            INSERT INTO api_personal_access_tokens (id, user_id, name, token_prefix, token_hash, scopes, resource_type)
            VALUES ('pat-1', 'u-author', 'Test', ?, ?, ?, 'personal')
        `).run(token.slice(0, 12), createHash("sha256").update(token).digest("hex"), JSON.stringify([
            "lixblogs:blog:read", "lixblogs:blog:write", "lixblogs:blog:publish",
        ]));
        const v1Request = (url, method = "GET") => new Request(`https://blogs.elixpo.com${url}`, {
            method,
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "If-Match": "*" },
        });

        await withSession("u-author", async () => {
            await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({ slugid: "b-v1" })));
        });

        const listed = await v1List(v1Request("/api/v1/blogs?status=scheduled"));
        assert.equal(listed.status, 200);
        const listedBody = await listed.json();
        assert.equal(listedBody.data.length, 1);
        assert.equal(listedBody.data[0].id, "b-v1");
        assert.equal(listedBody.data[0].status, "scheduled");
        assert.equal(listedBody.data[0].scheduledAt, NOW + 3600);

        const unpublished = await v1Unpublish(v1Request("/api/v1/blogs/b-v1/unpublish", "POST"), {
            params: Promise.resolve({ id: "b-v1" }),
        });
        assert.equal(unpublished.status, 200);
        const row = await getBlog(sqlite, "b-v1");
        assert.equal(row.status, "draft");
        assert.equal(row.scheduled_at, null);
    } finally {
        context.restore();
    }
});

test("secret scheduled posts stay hidden from indexable surfaces even after auto-publish", { skip }, async (t) => {
    freezeClock(t);
    withFetchStub(t);
    process.env.CRON_SECRET = "cron-secret-value";
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        await withSession("u-author", async () => {
            const res = await r.publish(jsonRequest("/api/blogs/publish", "POST", schedulePayload({
                slugid: "b-secret",
                title: "Secret Scheduled Launch",
                secret: true,
                scheduledAt: NOW + 600,
            })));
            assert.equal(res.status, 200);
        });
        sqlite.exec(`UPDATE blogs SET scheduled_at = ${NOW - 10} WHERE id = 'b-secret'`);

        const cron = await cronGet("cron-secret-value");
        assert.equal((await cron.json()).published, 1);
        const row = await getBlog(sqlite, "b-secret");
        assert.equal(row.status, "published");
        assert.equal(row.secret, 1, "secret setting must survive auto-publish");
        assert.equal(row.scheduled_at, null);

        const rssText = await (await r.rss(getRequest("/feed.xml"))).text();
        assert.equal(rssText.includes("Secret Scheduled Launch"), false);
        const sitemap = await fetchPublicSitemapRows(sqliteD1(sqlite));
        assert.equal(sitemap.blogs.some((b) => b.slug === "secret-scheduled-launch"), false);
    } finally {
        context.restore();
    }
});
