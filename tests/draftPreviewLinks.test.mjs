import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { signSession } = await import("../lib/auth.js");
const { compressBlogContent } = await import("../lib/compress.js");
const { purgeUser } = await import("../lib/purgeUser.js");

let DatabaseSync;
try {
    ({ DatabaseSync } = await import("node:sqlite"));
} catch {}
const skip = !DatabaseSync && "node:sqlite is not available on this runtime";

const COOKIES = Symbol.for("lixblogs.test.cookies");
const NOW = 1_800_000_000;
const ORIGIN = "https://blogs.elixpo.com";

let routesPromise;
function routes() {
    if (!routesPromise) {
        routesPromise = Promise.all([
            import("../lib/draftPreview.js"),
            import("../app/api/blogs/[slugid]/preview-links/route.js"),
            import("../app/api/blogs/[slugid]/preview-links/[linkId]/route.js"),
            import("../app/api/preview/[token]/route.js"),
            import("../app/api/v1/blogs/[id]/preview-links/route.js"),
            import("../app/api/v1/blogs/[id]/preview-links/[linkId]/route.js"),
            import("../app/preview/[token]/page.jsx"),
            import("../app/api/cron/scheduled-posts/route.js"),
            import("../app/api/blogs/[slugid]/route.js"),
            import("../app/robots.js"),
        ]).then(([lib, sessionLinks, sessionLink, publicPreview, v1Links, v1Link, page, cron, blogById, robotsMod]) => ({
            lib,
            sessionList: sessionLinks.GET,
            sessionCreate: sessionLinks.POST,
            sessionRevoke: sessionLink.DELETE,
            publicGet: publicPreview.GET,
            v1List: v1Links.GET,
            v1Create: v1Links.POST,
            v1Revoke: v1Link.DELETE,
            pageDefault: page.default,
            pageMeta: page.generateMetadata,
            cronGet: cron.GET,
            blogDelete: blogById.DELETE,
            robots: robotsMod.default,
        }));
    }
    return routesPromise;
}

function applyMigrations(sqlite) {
    sqlite.exec("PRAGMA foreign_keys = ON;");
    const dir = path.join(process.cwd(), "migrations");
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
        sqlite.exec(fs.readFileSync(path.join(dir, file), "utf8"));
    }
}

function draftBlocks(text) {
    return [
        {
            id: "p1",
            type: "paragraph",
            props: {},
            content: [{ type: "text", text, styles: {} }],
            children: [],
        },
        {
            id: "h1",
            type: "heading",
            props: { level: 2 },
            content: [{ type: "text", text: "Internal rollout plan", styles: {} }],
            children: [],
        },
    ];
}

function insertBlogRow(sqlite, { id, slug, authorId, status = "draft", title, content, secret = 0, memberOnly = 0, publishedAs = "personal", deletedAt = null, scheduledAt = null }) {
    sqlite.prepare(`
        INSERT INTO blogs (
            id, slugid, slug, title, subtitle, content, author_id, published_as, status,
            secret, member_only, read_time_minutes, created_at, updated_at, scheduled_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 3, ?, ?, ?, ?)
    `).run(
        id,
        id,
        slug,
        title,
        "Review subtitle for writers",
        compressBlogContent(content),
        authorId,
        publishedAs,
        status,
        secret,
        memberOnly,
        NOW - 500,
        NOW - 100,
        scheduledAt,
        deletedAt,
    );
}

function setup() {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const now = Math.floor(Date.now() / 1000);
    sqlite.exec(`
        INSERT INTO users (id, email, username, display_name, tier) VALUES
            ('u-author', 'author@example.com', 'author', 'Story Author', 'pro'),
            ('u-other', 'other@example.com', 'other', 'Other User', 'free'),
            ('u-editor', 'editor@example.com', 'editor', 'Editor Collab', 'free'),
            ('u-viewer', 'viewer@example.com', 'viewer', 'Viewer Collab', 'free'),
            ('u-orgwriter', 'orgwriter@example.com', 'orgwriter', 'Org Writer', 'free');

        INSERT INTO namespaces (name, owner_type, owner_id) VALUES
            ('author', 'user', 'u-author'),
            ('other', 'user', 'u-other'),
            ('editor', 'user', 'u-editor'),
            ('viewer', 'user', 'u-viewer'),
            ('orgwriter', 'user', 'u-orgwriter'),
            ('puborg', 'org', 'o-pub');

        INSERT INTO orgs (id, slug, name, owner_id, visibility) VALUES
            ('o-pub', 'puborg', 'Publication Org', 'u-author', 'public');

        INSERT INTO org_members (org_id, user_id, role) VALUES
            ('o-pub', 'u-author', 'admin'),
            ('o-pub', 'u-orgwriter', 'write'),
            ('o-pub', 'u-viewer', 'viewer');
    `);

    insertBlogRow(sqlite, {
        id: "b-draft",
        slug: "unreleased-telemetry-design",
        authorId: "u-author",
        title: "Unreleased Telemetry Design",
        content: draftBlocks("Embargoed metrics pipeline details for internal reviewers only"),
    });
    insertBlogRow(sqlite, {
        id: "b-secret",
        slug: "anonymous-token-draft",
        authorId: "u-author",
        title: "Anonymous Whistleblower Draft",
        content: draftBlocks("Sensitive anonymous findings that must stay member gated publicly"),
        secret: 1,
        memberOnly: 1,
    });
    insertBlogRow(sqlite, {
        id: "b-sched",
        slug: "scheduled-release-notes",
        authorId: "u-author",
        status: "scheduled",
        scheduledAt: NOW + 3600,
        title: "Scheduled Release Notes Preview",
        content: draftBlocks("Upcoming release notes for next week"),
    });
    insertBlogRow(sqlite, {
        id: "b-org",
        slug: "org-editorial-draft",
        authorId: "u-author",
        publishedAs: "org:o-pub",
        title: "Org Editorial Draft Review",
        content: draftBlocks("Organization publication draft body for editors"),
    });
    insertBlogRow(sqlite, {
        id: "b-other",
        slug: "other-personal-draft",
        authorId: "u-other",
        title: "Other Person Draft Story",
        content: draftBlocks("Another user private draft text"),
    });
    insertBlogRow(sqlite, {
        id: "b-trashed",
        slug: "trashed-draft-story",
        authorId: "u-author",
        status: "trashed",
        deletedAt: NOW - 60,
        title: "Trashed Draft Story",
        content: draftBlocks("Trashed story body should not leak"),
    });

    const tagStmt = sqlite.prepare("INSERT INTO blog_tags (blog_id, tag) VALUES (?, ?)");
    tagStmt.run("b-draft", "engineering");
    tagStmt.run("b-draft", "roadmap");

    sqlite.prepare(
        "INSERT INTO blog_co_authors (blog_id, user_id, role, status) VALUES ('b-draft', 'u-editor', 'editor', 'accepted')",
    ).run();
    sqlite.prepare(
        "INSERT INTO blog_co_authors (blog_id, user_id, role, status) VALUES ('b-draft', 'u-viewer', 'viewer', 'accepted')",
    ).run();

    sqlite.prepare(
        "INSERT INTO blogs (id, slugid, slug, title, author_id, status, view_count, created_at, updated_at) VALUES ('b-live', 'b-live', 'already-published-live', 'Already Live Story', 'u-author', 'published', 42, ?, ?)",
    ).run(now, now);

    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

async function withSession(userId, callback) {
    process.env.SESSION_SECRET = "draft-preview-test-secret";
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

function freezeClock(t, seconds = NOW) {
    return t.mock.method(Date, "now", () => seconds * 1000);
}

function jsonRequest(url, method = "GET", body) {
    return new Request(`${ORIGIN}${url}`, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
}

const p = (slugid, extra = {}) => ({ params: Promise.resolve({ slugid, ...extra }) });
const pId = (id, extra = {}) => ({ params: Promise.resolve({ id, ...extra }) });
const pToken = (token) => ({ params: Promise.resolve({ token }) });

async function createLink(r, userId, slugid = "b-draft", body = {}) {
    return withSession(userId, async () => {
        const res = await r.sessionCreate(
            jsonRequest(`/api/blogs/${slugid}/preview-links`, "POST", body),
            p(slugid),
        );
        return res;
    });
}

function linkRowCount(sqlite, where = "", ...binds) {
    return sqlite.prepare(`SELECT COUNT(*) AS n FROM blog_preview_links${where ? ` WHERE ${where}` : ""}`).get(...binds).n;
}

function insertPat(sqlite, { id, userId, token, scopes }) {
    sqlite.prepare(`
        INSERT INTO api_personal_access_tokens (id, user_id, name, token_prefix, token_hash, scopes, resource_type)
        VALUES (?, ?, 'Test PAT', ?, ?, ?, 'personal')
    `).run(id, userId, token.slice(0, 12), createHash("sha256").update(token).digest("hex"), JSON.stringify(scopes));
}

function patRequest(url, token, { method = "GET", body, headers = {} } = {}) {
    const allHeaders = { Authorization: `Bearer ${token}`, ...headers };
    if (body !== undefined) allHeaders["Content-Type"] = "application/json";
    return new Request(`${ORIGIN}${url}`, {
        method,
        headers: allHeaders,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
}

test("migration creates blog_preview_links with FK constraints and hashed-token uniqueness", { skip }, async (t) => {
    freezeClock(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        assert.equal(sqlite.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
        const fks = sqlite.prepare("PRAGMA foreign_key_list(blog_preview_links)").all();
        const targets = fks.map((fk) => `${fk.table}.${fk.from}`).sort();
        assert.deepEqual(targets, ["blogs.blog_id", "users.created_by"]);

        const created = await createLink(r, "u-author");
        assert.equal(created.status, 201);
        const body = await created.json();
        assert.equal(body.ok, true);
        assert.match(body.token, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(body.path, `/preview/${body.token}`);
        assert.equal(body.url, `${ORIGIN}/preview/${body.token}`);
        assert.equal(body.link.status, "active");
        assert.equal(body.link.expiresAt, NOW + 72 * 3600);

        const row = sqlite.prepare("SELECT * FROM blog_preview_links WHERE id = ?").get(body.link.id);
        assert.equal(row.token_hash, createHash("sha256").update(body.token).digest("hex"));
        assert.notEqual(row.token_hash, body.token);
        assert.equal(row.token_prefix, body.token.slice(0, 10));
        assert.ok(!JSON.stringify(body.link).includes(row.token_hash));
        assert.ok(!JSON.stringify(body.link).includes(body.token));

        const second = await createLink(r, "u-author");
        const secondBody = await second.json();
        assert.notEqual(secondBody.token, body.token);
        assert.equal(linkRowCount(sqlite), 2);
    } finally {
        context.restore();
    }
});

test("expiresInHours defaults to 72 and accepts integer bounds 1..720 while rejecting bad values", { skip }, async (t) => {
    freezeClock(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        const defaults = await (await createLink(r, "u-author", "b-draft", {})).json();
        assert.equal(defaults.link.expiresAt, NOW + 72 * 3600);

        for (const hours of [1, 24, 168, 720]) {
            const res = await createLink(r, "u-author", "b-draft", { expiresInHours: hours });
            assert.equal(res.status, 201, `expiresInHours=${hours} should be accepted`);
            assert.equal((await res.json()).link.expiresAt, NOW + hours * 3600);
        }

        const before = linkRowCount(sqlite);
        for (const bad of [0, -5, 721, 1.5, "24", null, true, {}]) {
            const res = await createLink(r, "u-author", "b-draft", { expiresInHours: bad });
            assert.equal(res.status, 400, `expiresInHours=${JSON.stringify(bad)} must return 400`);
        }
        assert.equal(linkRowCount(sqlite), before, "invalid payloads must not insert rows");
    } finally {
        context.restore();
    }
});

test("session preview-link management enforces authentication and canEditBlog roles", { skip }, async (t) => {
    freezeClock(t);
    const r = await routes();
    const { context } = setup();
    try {
        const anonGet = await r.sessionList(jsonRequest("/api/blogs/b-draft/preview-links"), p("b-draft"));
        assert.equal(anonGet.status, 401);
        const anonPost = await r.sessionCreate(jsonRequest("/api/blogs/b-draft/preview-links", "POST", {}), p("b-draft"));
        assert.equal(anonPost.status, 401);

        const outsiderGet = await createLink(r, "u-other").then(() =>
            withSession("u-other", () => r.sessionList(jsonRequest("/api/blogs/b-draft/preview-links"), p("b-draft"))),
        );
        assert.equal(outsiderGet.status, 403);
        const outsiderPost = await createLink(r, "u-other", "b-draft", {});
        assert.equal(outsiderPost.status, 403);

        const viewerCoauthor = await createLink(r, "u-viewer", "b-draft", {});
        assert.equal(viewerCoauthor.status, 403, "viewer-only co-author must not create preview links");

        const editorCoauthor = await createLink(r, "u-editor", "b-draft", { expiresInHours: 24 });
        assert.equal(editorCoauthor.status, 201, "accepted editor co-author may create preview links");

        const orgWriter = await createLink(r, "u-orgwriter", "b-org", {});
        assert.equal(orgWriter.status, 201, "org write member may create preview links for org drafts");

        const orgViewer = await createLink(r, "u-viewer", "b-org", {});
        assert.equal(orgViewer.status, 403, "org viewer member must not create preview links");

        const ownerList = await withSession("u-author", () =>
            r.sessionList(jsonRequest("/api/blogs/b-draft/preview-links"), p("b-draft")),
        );
        assert.equal(ownerList.status, 200);
        const ownerBody = await ownerList.json();
        assert.equal(ownerBody.links.length, 1, "only b-draft links are listed for b-draft");
        assert.equal(ownerBody.maxActiveLinks, 25);
        assert.ok(!JSON.stringify(ownerBody).includes("token_hash"));
    } finally {
        context.restore();
    }
});

test("revocation is idempotent, scoped to the owning blog, and disables public access", { skip }, async (t) => {
    const clock = { current: NOW };
    t.mock.method(Date, "now", () => clock.current * 1000);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        const created = await (await createLink(r, "u-author", "b-draft")).json();
        const anonPublic = await r.publicGet(jsonRequest(`/api/preview/${created.token}`), pToken(created.token));
        assert.equal(anonPublic.status, 200);

        const outsiderRevoke = await withSession("u-other", () =>
            r.sessionRevoke(
                jsonRequest(`/api/blogs/b-other/preview-links/${created.link.id}`, "DELETE"),
                p("b-other", { linkId: created.link.id }),
            ),
        );
        assert.equal(outsiderRevoke.status, 404, "owner of another blog must not revoke this blog's link");

        const wrongBlogOwnerRevoke = await withSession("u-author", () =>
            r.sessionRevoke(
                jsonRequest(`/api/blogs/b-sched/preview-links/${created.link.id}`, "DELETE"),
                p("b-sched", { linkId: created.link.id }),
            ),
        );
        assert.equal(wrongBlogOwnerRevoke.status, 404, "link ID is scoped to its blog even for same author");

        const revoked = await withSession("u-author", () =>
            r.sessionRevoke(
                jsonRequest(`/api/blogs/b-draft/preview-links/${created.link.id}`, "DELETE"),
                p("b-draft", { linkId: created.link.id }),
            ),
        );
        assert.equal(revoked.status, 200);
        assert.equal((await revoked.json()).ok, true);

        const after = await r.publicGet(jsonRequest(`/api/preview/${created.token}`), pToken(created.token));
        assert.equal(after.status, 404);

        clock.current = NOW + 50;
        const secondRevoke = await withSession("u-author", () =>
            r.sessionRevoke(
                jsonRequest(`/api/blogs/b-draft/preview-links/${created.link.id}`, "DELETE"),
                p("b-draft", { linkId: created.link.id }),
            ),
        );
        assert.equal(secondRevoke.status, 200);
        const row = sqlite.prepare("SELECT revoked_at FROM blog_preview_links WHERE id = ?").get(created.link.id);
        assert.equal(row.revoked_at, NOW, "idempotent revoke preserves original revoked_at timestamp");

        const missing = await withSession("u-author", () =>
            r.sessionRevoke(
                jsonRequest("/api/blogs/b-draft/preview-links/does-not-exist", "DELETE"),
                p("b-draft", { linkId: "does-not-exist" }),
            ),
        );
        assert.equal(missing.status, 404);
    } finally {
        context.restore();
    }
});

test("trashed and missing stories cannot create preview links", { skip }, async (t) => {
    freezeClock(t);
    const r = await routes();
    const { context } = setup();
    try {
        const trashed = await createLink(r, "u-author", "b-trashed", {});
        assert.equal(trashed.status, 404);
        const missing = await createLink(r, "u-author", "missing-blog", {});
        assert.equal(missing.status, 404);
    } finally {
        context.restore();
    }
});

test("active preview links are capped at 25 per story and expired or revoked links free capacity", { skip }, async (t) => {
    freezeClock(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        const ids = [];
        for (let i = 0; i < 25; i += 1) {
            const res = await createLink(r, "u-author", "b-draft", { expiresInHours: 24 });
            assert.equal(res.status, 201);
            ids.push((await res.json()).link.id);
        }
        const overflow = await createLink(r, "u-author", "b-draft", { expiresInHours: 24 });
        assert.equal(overflow.status, 409);

        await withSession("u-author", () =>
            r.sessionRevoke(
                jsonRequest(`/api/blogs/b-draft/preview-links/${ids[0]}`, "DELETE"),
                p("b-draft", { linkId: ids[0] }),
            ),
        );
        assert.equal((await createLink(r, "u-author", "b-draft", { expiresInHours: 24 })).status, 201);

        sqlite.prepare("UPDATE blog_preview_links SET expires_at = ? WHERE blog_id = 'b-draft'").run(NOW - 1);
        assert.equal((await createLink(r, "u-author", "b-draft", { expiresInHours: 24 })).status, 201);

        assert.equal((await createLink(r, "u-other", "b-other", {})).status, 201);
        assert.ok(linkRowCount(sqlite, "blog_id = 'b-other'") === 1, "cap is per story");
    } finally {
        context.restore();
    }
});

test("public preview resolves compressed blocks, tags, and member-only content without side effects", { skip }, async (t) => {
    freezeClock(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        const created = await (await createLink(r, "u-author", "b-draft")).json();
        const res = await r.publicGet(jsonRequest(`/api/preview/${created.token}`), pToken(created.token));
        assert.equal(res.status, 200);
        assert.match(res.headers.get("cache-control") || "", /no-store/);
        assert.match(res.headers.get("cache-control") || "", /private/);
        assert.match(res.headers.get("x-robots-tag") || "", /noindex/);

        const body = await res.json();
        assert.equal(body.blog.id, "b-draft");
        assert.equal(body.blog.title, "Unreleased Telemetry Design");
        assert.ok(Array.isArray(body.blog.blocks));
        assert.ok(JSON.stringify(body.blog.blocks).includes("Embargoed metrics pipeline details"));
        assert.deepEqual(body.blog.tags, ["engineering", "roadmap"]);
        assert.ok(body.blog.word_count > 5);
        assert.equal(body.preview.expiresAt, NOW + 72 * 3600);
        assert.ok(!JSON.stringify(body).includes(created.token));

        const linkRow = sqlite.prepare("SELECT view_count, last_viewed_at FROM blog_preview_links WHERE id = ?").get(created.link.id);
        assert.equal(linkRow.view_count, 1);
        assert.equal(linkRow.last_viewed_at, NOW);
        assert.equal(sqlite.prepare("SELECT view_count FROM blogs WHERE id = 'b-draft'").get().view_count, 0);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM blog_views").get().n, 0);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM analytics_events").get().n, 0);

        const secretLink = await (await createLink(r, "u-author", "b-secret")).json();
        const secretRes = await r.publicGet(jsonRequest(`/api/preview/${secretLink.token}`), pToken(secretLink.token));
        assert.equal(secretRes.status, 200);
        const secretBody = await secretRes.json();
        assert.equal(secretBody.blog.secret, 1);
        assert.ok(JSON.stringify(secretBody.blog.blocks).includes("Sensitive anonymous findings"));
        assert.equal(secretBody.blog.author_username, null);
        assert.equal(secretBody.blog.author_name, null);
        assert.equal(secretBody.blog.author_avatar, null);
        assert.equal(secretBody.blog.author_designation, null);
        assert.deepEqual(secretBody.blog.co_authors, []);
        const serialized = JSON.stringify(secretBody);
        assert.ok(!serialized.includes("u-author"), "secret author id must not leak");
        assert.ok(!serialized.includes("author@example.com"), "secret author email must not leak");
        assert.ok(!serialized.includes('"Story Author"'), "secret author display name must not leak");
    } finally {
        context.restore();
    }
});

test("public preview returns an identical private/no-store 404 for unknown, malformed, expired, revoked, and trashed targets", { skip }, async (t) => {
    freezeClock(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        const valid = await (await createLink(r, "u-author", "b-draft", { expiresInHours: 1 })).json();
        const expired = await (await createLink(r, "u-author", "b-draft", { expiresInHours: 1 })).json();
        const revoked = await (await createLink(r, "u-author", "b-draft", { expiresInHours: 1 })).json();

        sqlite.prepare("UPDATE blog_preview_links SET expires_at = ? WHERE id = ?").run(NOW, expired.link.id);
        sqlite.prepare("UPDATE blog_preview_links SET revoked_at = ? WHERE id = ?").run(NOW - 5, revoked.link.id);

        const trashedLink = await (await createLink(r, "u-author", "b-live", {})).json();
        sqlite.prepare("UPDATE blogs SET status = 'trashed', deleted_at = ? WHERE id = 'b-live'").run(NOW - 10);

        const candidates = [
            "A".repeat(43),
            "short",
            "bad token with spaces",
            "../../etc/passwd",
            "",
            valid.token + "extra",
        ];
        const bodies = [];
        const statuses = [];
        for (const token of candidates) {
            const res = await r.publicGet(jsonRequest(`/api/preview/${encodeURIComponent(token)}`), pToken(token));
            statuses.push(res.status);
            assert.match(res.headers.get("cache-control") || "", /no-store/);
            bodies.push(await res.json());
        }
        for (const token of [expired.token, revoked.token, trashedLink.token]) {
            const res = await r.publicGet(jsonRequest(`/api/preview/${token}`), pToken(token));
            statuses.push(res.status);
            assert.match(res.headers.get("cache-control") || "", /no-store/);
            bodies.push(await res.json());
        }
        assert.deepEqual(new Set(statuses), new Set([404]));
        for (const body of bodies) assert.deepEqual(body, bodies[0]);
        assert.equal(
            sqlite.prepare("SELECT view_count FROM blog_preview_links WHERE id = ?").get(expired.link.id).view_count,
            0,
            "expired token lookup must not increment view_count",
        );

        sqlite.prepare("UPDATE blogs SET status = 'published', deleted_at = NULL WHERE id = 'b-live'").run();
        const restored = await r.publicGet(jsonRequest(`/api/preview/${trashedLink.token}`), pToken(trashedLink.token));
        assert.equal(restored.status, 200, "untrashing restores non-expired non-revoked preview links");
    } finally {
        context.restore();
    }
});

test("expired links also cannot resolve even when expiry equals current second boundary", { skip }, async (t) => {
    const clock = { current: NOW };
    t.mock.method(Date, "now", () => clock.current * 1000);
    const r = await routes();
    const { context } = setup();
    try {
        const created = await (await createLink(r, "u-author", "b-draft", { expiresInHours: 2 })).json();
        const ok = await r.publicGet(jsonRequest(`/api/preview/${created.token}`), pToken(created.token));
        assert.equal(ok.status, 200);

        clock.current = NOW + 2 * 3600;
        const atBoundary = await r.publicGet(jsonRequest(`/api/preview/${created.token}`), pToken(created.token));
        assert.equal(atBoundary.status, 404);

        clock.current = NOW + 2 * 3600 - 1;
        const beforeBoundary = await r.publicGet(jsonRequest(`/api/preview/${created.token}`), pToken(created.token));
        assert.equal(beforeBoundary.status, 200);
    } finally {
        context.restore();
    }
});

test("preview page is noindex/nofollow, never leaks draft title into metadata, and sets canEdit correctly", { skip }, async (t) => {
    freezeClock(t);
    const r = await routes();
    const { context } = setup();
    try {
        const meta = await r.pageMeta({ params: Promise.resolve({ token: "irrelevant" }) });
        assert.equal(meta.robots.index, false);
        assert.equal(meta.robots.follow, false);
        assert.equal(meta.referrer, "no-referrer");
        assert.ok(!JSON.stringify(meta).includes("Unreleased Telemetry Design"));

        const created = await (await createLink(r, "u-author", "b-draft")).json();

        const anonPage = await r.pageDefault(pToken(created.token));
        assert.equal(anonPage.props.state, "ready");
        assert.equal(anonPage.props.blog.id, "b-draft");
        assert.equal(anonPage.props.canEdit, false);
        assert.equal(anonPage.props.preview.expiresAt, NOW + 72 * 3600);

        const outsiderPage = await withSession("u-other", () => r.pageDefault(pToken(created.token)));
        assert.equal(outsiderPage.props.canEdit, false);

        const authorPage = await withSession("u-author", () => r.pageDefault(pToken(created.token)));
        assert.equal(authorPage.props.canEdit, true);

        const secretLink = await (await createLink(r, "u-author", "b-secret")).json();
        const secretPage = await r.pageDefault(pToken(secretLink.token));
        assert.equal(secretPage.props.blog.secret, 1);
        assert.equal(secretPage.props.blog.author_username, null);

        const missingPage = await r.pageDefault(pToken("Z".repeat(43)));
        assert.equal(missingPage.props.state, "unavailable");
        assert.equal(missingPage.props.blog, undefined);

        const robots = r.robots();
        assert.ok(robots.rules.disallow.includes("/preview/"));
    } finally {
        context.restore();
    }
});

test("v1 preview-link endpoints enforce PAT scopes, If-Match preconditions, 404 for non-editors, and write audit rows", { skip }, async (t) => {
    freezeClock(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        const authorToken = `lix_pat_pva_${"a".repeat(36)}`;
        const readOnlyToken = `lix_pat_pvb_${"b".repeat(36)}`;
        const outsiderToken = `lix_pat_pvc_${"c".repeat(36)}`;
        insertPat(sqlite, {
            id: "pat-author",
            userId: "u-author",
            token: authorToken,
            scopes: ["lixblogs:blog:read", "lixblogs:blog:write"],
        });
        insertPat(sqlite, {
            id: "pat-read",
            userId: "u-author",
            token: readOnlyToken,
            scopes: ["lixblogs:blog:read"],
        });
        insertPat(sqlite, {
            id: "pat-other",
            userId: "u-other",
            token: outsiderToken,
            scopes: ["lixblogs:blog:read", "lixblogs:blog:write"],
        });

        const readOnlyCreate = await r.v1Create(
            patRequest("/api/v1/blogs/b-draft/preview-links", readOnlyToken, {
                method: "POST",
                body: { expiresInHours: 24 },
                headers: { "If-Match": "*" },
            }),
            pId("b-draft"),
        );
        assert.equal(readOnlyCreate.status, 403);
        assert.equal((await readOnlyCreate.json()).error.code, "insufficient_scope");

        const outsiderList = await r.v1List(
            patRequest("/api/v1/blogs/b-draft/preview-links", outsiderToken),
            pId("b-draft"),
        );
        assert.equal(outsiderList.status, 404);
        assert.equal((await outsiderList.json()).error.code, "blog_not_found");

        const noIfMatch = await r.v1Create(
            patRequest("/api/v1/blogs/b-draft/preview-links", authorToken, { method: "POST", body: {} }),
            pId("b-draft"),
        );
        assert.equal(noIfMatch.status, 428);

        const wrongEtag = await r.v1Create(
            patRequest("/api/v1/blogs/b-draft/preview-links", authorToken, {
                method: "POST",
                body: {},
                headers: { "If-Match": '"stale-etag"' },
            }),
            pId("b-draft"),
        );
        assert.equal(wrongEtag.status, 412);

        const badExpiry = await r.v1Create(
            patRequest("/api/v1/blogs/b-draft/preview-links", authorToken, {
                method: "POST",
                body: { expiresInHours: 999 },
                headers: { "If-Match": "*" },
            }),
            pId("b-draft"),
        );
        assert.equal(badExpiry.status, 400);

        const created = await r.v1Create(
            patRequest("/api/v1/blogs/b-draft/preview-links", authorToken, {
                method: "POST",
                body: { expiresInHours: 24 },
                headers: { "If-Match": "*" },
            }),
            pId("b-draft"),
        );
        assert.equal(created.status, 201);
        const createdBody = await created.json();
        const linkId = createdBody.data.id;
        assert.ok(created.headers.get("etag"));
        assert.equal(createdBody.data.expiresAt, NOW + 24 * 3600);

        const listed = await r.v1List(
            patRequest("/api/v1/blogs/b-draft/preview-links", readOnlyToken),
            pId("b-draft"),
        );
        assert.equal(listed.status, 200);
        const listedBody = await listed.json();
        assert.equal(listedBody.data.length, 1);
        assert.ok(!JSON.stringify(listedBody).includes(createdBody.data.token));

        const revokeNoMatch = await r.v1Revoke(
            patRequest(`/api/v1/blogs/b-draft/preview-links/${linkId}`, authorToken, { method: "DELETE" }),
            pId("b-draft", { linkId }),
        );
        assert.equal(revokeNoMatch.status, 428);

        const revoked = await r.v1Revoke(
            patRequest(`/api/v1/blogs/b-draft/preview-links/${linkId}`, authorToken, {
                method: "DELETE",
                headers: { "If-Match": "*" },
            }),
            pId("b-draft", { linkId }),
        );
        assert.equal(revoked.status, 200);
        assert.equal((await revoked.json()).data.revoked, true);

        const pubAfterRevoke = await r.publicGet(
            jsonRequest(`/api/preview/${createdBody.data.token}`),
            pToken(createdBody.data.token),
        );
        assert.equal(pubAfterRevoke.status, 404);

        const audits = sqlite.prepare("SELECT action, resource_id FROM api_audit_events ORDER BY created_at, rowid").all();
        assert.ok(audits.some((a) => a.action === "blogs.preview_links.create" && a.resource_id === linkId));
        assert.ok(audits.some((a) => a.action === "blogs.preview_links.revoke" && a.resource_id === linkId));
        assert.ok(audits.some((a) => a.action === "blogs.preview_links.list"));

        const docs = fs.readFileSync("content/docs/api.md", "utf8");
        assert.ok(docs.includes("/api/v1/blogs/{id}/preview-links"));
        assert.ok(docs.includes("/api/v1/blogs/{id}/preview-links/{linkId}"));
    } finally {
        context.restore();
    }
});

test("purgeUser removes victim-owned and victim-created preview links on other blogs while preserving other users' links", { skip }, async (t) => {
    freezeClock(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        sqlite.exec(`
            INSERT INTO users (id, email, username, display_name) VALUES ('u-purge', 'purge@example.com', 'purgeguy', 'Purge Guy');
            INSERT INTO namespaces (name, owner_type, owner_id) VALUES ('purgeguy', 'user', 'u-purge');
        `);
        insertBlogRow(sqlite, {
            id: "b-purge-own",
            slug: "purge-owned-draft",
            authorId: "u-purge",
            title: "Purge Owned Draft Story",
            content: draftBlocks("Draft owned by user who will be purged"),
        });

        const ownLink = await (await createLink(r, "u-purge", "b-purge-own")).json();
        const onOtherLink = await r.lib.createPreviewLink(sqliteD1(sqlite), {
            blogId: "b-other",
            userId: "u-purge",
            expiresInHours: 48,
            now: NOW,
        });
        assert.equal(onOtherLink.ok, true);
        const survivorLink = await (await createLink(r, "u-other", "b-other")).json();

        await purgeUser(sqliteD1(sqlite), "u-purge", { deleteMedia: false });
        assert.equal(linkRowCount(sqlite, "id = ?", ownLink.link.id), 0);
        assert.equal(linkRowCount(sqlite, "id = ?", onOtherLink.link.id), 0);
        assert.equal(linkRowCount(sqlite, "id = ?", survivorLink.link.id), 1);
    } finally {
        context.restore();
    }
});

test("explicit blog-scoped cleanup survives with foreign key cascades disabled during purge", { skip }, async (t) => {
    freezeClock(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        sqlite.exec(`
            INSERT INTO users (id, email, username, display_name) VALUES ('u-purge', 'purge@example.com', 'purgeguy', 'Purge Guy');
            INSERT INTO namespaces (name, owner_type, owner_id) VALUES ('purgeguy', 'user', 'u-purge');
        `);
        insertBlogRow(sqlite, {
            id: "b-purge-a",
            slug: "purge-blog-alpha",
            authorId: "u-purge",
            title: "Purge Alpha Draft",
            content: draftBlocks("Alpha body"),
        });
        insertBlogRow(sqlite, {
            id: "b-purge-b",
            slug: "purge-blog-beta",
            authorId: "u-purge",
            title: "Purge Beta Draft",
            content: draftBlocks("Beta body"),
        });
        await createLink(r, "u-purge", "b-purge-a");
        await createLink(r, "u-purge", "b-purge-b");
        await r.lib.createPreviewLink(sqliteD1(sqlite), { blogId: "b-other", userId: "u-purge", expiresInHours: 12, now: NOW });
        const keep = await (await createLink(r, "u-other", "b-other")).json();

        sqlite.exec("PRAGMA foreign_keys = OFF;");
        try {
            const summary = await purgeUser(sqliteD1(sqlite), "u-purge", { deleteMedia: false });
            assert.equal(summary.found, true);
            assert.equal(summary.blogsDeleted, 2);
            assert.equal(linkRowCount(sqlite, "created_by = 'u-purge'"), 0);
            assert.equal(linkRowCount(sqlite, "blog_id IN ('b-purge-a', 'b-purge-b')"), 0);
            assert.equal(linkRowCount(sqlite, "id = ?", keep.link.id), 1);
        } finally {
            sqlite.exec("PRAGMA foreign_keys = ON;");
        }
        assert.equal(sqlite.prepare("PRAGMA foreign_key_check").all().length, 0);
    } finally {
        context.restore();
    }
});

test("hard-deleting a blog removes its preview links and leaves unrelated links alone", { skip }, async (t) => {
    freezeClock(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        const target = await (await createLink(r, "u-author", "b-draft")).json();
        const survivor = await (await createLink(r, "u-other", "b-other")).json();

        const del = await withSession("u-author", () =>
            r.blogDelete(jsonRequest("/api/blogs/b-draft", "DELETE"), p("b-draft")),
        );
        assert.equal(del.status, 200);
        assert.equal(linkRowCount(sqlite, "id = ?", target.link.id), 0);
        assert.equal(linkRowCount(sqlite, "id = ?", survivor.link.id), 1);

        const sources = [
            "app/api/blogs/[slugid]/route.js",
            "app/api/v1/blogs/[id]/route.js",
            "app/api/moderation/action/route.js",
            "lib/purgeUser.js",
        ];
        for (const rel of sources) {
            const src = fs.readFileSync(rel, "utf8");
            assert.ok(src.includes("DELETE FROM blog_preview_links"), `${rel} must explicitly clean blog_preview_links`);
        }
    } finally {
        context.restore();
    }
});

test("cron cleanup purges links expired or revoked over 30 days ago while keeping active and recent links", { skip }, async (t) => {
    freezeClock(t);
    const r = await routes();
    const { sqlite, context } = setup();
    process.env.CRON_SECRET = "preview-cron-secret";
    t.after(() => { delete process.env.CRON_SECRET; });
    try {
        const day = 86400;
        const seed = (id, expiresOffset, revokedOffset) => {
            sqlite.prepare(`
                INSERT INTO blog_preview_links (id, blog_id, created_by, token_hash, token_prefix, expires_at, revoked_at, created_at)
                VALUES (?, 'b-draft', 'u-author', ?, ?, ?, ?, ?)
            `).run(id, `hash-${id}-${"0".repeat(40)}`.slice(0, 64), id.slice(0, 10), NOW + expiresOffset, revokedOffset === null ? null : NOW + revokedOffset, NOW - 60 * day);
        };

        seed("stale-expired", -31 * day, null);
        seed("recent-expired", -29 * day, null);
        seed("stale-revoked-future-exp", 10 * day, -40 * day);
        seed("active-fresh", 2 * day, null);
        seed("stale-exp-recent-revoke", -90 * day, -3600);

        const res = await r.cronGet(new Request(`${ORIGIN}/api/cron/scheduled-posts`, {
            headers: { Authorization: "Bearer preview-cron-secret" },
        }));
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.ok, true);
        assert.equal(body.cleanedPreviewLinks, 3);

        const remaining = sqlite.prepare("SELECT id FROM blog_preview_links ORDER BY id").all().map((row) => row.id);
        assert.deepEqual(remaining, ["active-fresh", "recent-expired"]);
    } finally {
        context.restore();
    }
});

test("new modules and routes are edge-compatible and new JSX compiles cleanly", { skip }, async (t) => {
    const routeFiles = [
        "app/api/blogs/[slugid]/preview-links/route.js",
        "app/api/blogs/[slugid]/preview-links/[linkId]/route.js",
        "app/api/preview/[token]/route.js",
        "app/api/v1/blogs/[id]/preview-links/route.js",
        "app/api/v1/blogs/[id]/preview-links/[linkId]/route.js",
        "app/preview/[token]/page.jsx",
    ];
    for (const rel of routeFiles) {
        const src = fs.readFileSync(rel, "utf8");
        assert.ok(src.includes("export const runtime = 'edge'"), `${rel} must run on the edge runtime`);
    }

    const sharedFiles = [
        "lib/draftPreview.js",
        ...routeFiles,
        "app/preview/[token]/client.jsx",
        "src/components/DraftPreviewModal.jsx",
    ];
    for (const rel of sharedFiles) {
        const src = fs.readFileSync(rel, "utf8");
        assert.ok(!/from\s+['"]node:/.test(src), `${rel} must not import Node built-ins (edge runtime)`);
        assert.ok(!src.includes("require("), `${rel} must not use CommonJS require`);
        const out = ts.transpileModule(src, {
            fileName: rel,
            reportDiagnostics: true,
            compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        });
        const errors = (out.diagnostics || []).filter((d) => d.category === ts.DiagnosticCategory.Error);
        assert.deepEqual(
            errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, "\n")),
            [],
            `${rel} must compile without syntax errors`,
        );
    }

    const writePage = fs.readFileSync("src/views/WritePage.jsx", "utf8");
    assert.ok(writePage.includes("DraftPreviewModal"), "WritePage renders the preview link modal");
    assert.ok(!writePage.includes("${window.location.origin}/${username}/${slug || slugid}"), "broken copy-URL placeholder removed");

    const modalSrc = fs.readFileSync("src/components/DraftPreviewModal.jsx", "utf8");
    assert.ok(modalSrc.includes('role="dialog"'), "modal exposes dialog semantics");
    assert.ok(modalSrc.includes('aria-modal="true"'), "modal marks itself modal");
});
