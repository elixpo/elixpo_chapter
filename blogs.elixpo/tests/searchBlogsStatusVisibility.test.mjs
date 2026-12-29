import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import test from "node:test";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { signSession } = await import("../lib/auth.js");
const { GET: searchBlogsGET } = await import("../app/api/search/blogs/route.js");
const { GET: blogsListGET } = await import("../app/api/blogs/list/route.js");
const { GET: resolveGET } = await import("../app/api/resolve/route.js");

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
            ('u-bob', 'bob@example.com', 'bob', 'Bob'),
            ('u-carol', 'carol@example.com', 'carol', 'Carol');

        INSERT INTO orgs (id, slug, name, owner_id, visibility) VALUES
            ('org-pub', 'acme', 'Acme', 'u-alice', 'public'),
            ('org-priv', 'secret-team', 'Secret Team', 'u-carol', 'private');

        INSERT INTO blogs (id, slug, title, subtitle, author_id, published_as, status, secret, deleted_at, published_at, created_at, updated_at) VALUES
            ('b-pub', 'live-post', 'Live Public Post', 'Public subtitle', 'u-alice', 'personal', 'published', 0, NULL, ${now - 300}, ${now - 400}, ${now - 300}),
            ('b-unl', 'unlisted-post', 'Unlisted Public Post', 'Unlisted subtitle', 'u-alice', 'personal', 'unlisted', 0, NULL, ${now - 280}, ${now - 400}, ${now - 280}),
            ('b-secret-pub', 'anon-secret-post', 'Anonymous Published Secret', 'Public secret subtitle', 'u-carol', 'personal', 'published', 1, NULL, ${now - 260}, ${now - 400}, ${now - 260}),
            ('b-org-pub', 'org-public-post', 'Org Public Post', 'Org subtitle', 'u-carol', 'org:org-pub', 'published', 0, NULL, ${now - 240}, ${now - 400}, ${now - 240}),
            ('b-org-priv', 'org-private-post', 'Org Private Confidential Post', 'Members only subtitle', 'u-carol', 'org:org-priv', 'published', 0, NULL, ${now - 230}, ${now - 400}, ${now - 230}),
            ('b-trashed', 'trashed-public-post', 'Trashed Public Post', 'Old subtitle', 'u-alice', 'personal', 'published', 0, ${now - 100}, ${now - 500}, ${now - 600}, ${now - 100}),
            ('b-draft-alice', 'secret-launch-draft', 'Secret Launch Draft', 'Unannounced pricing and client names', 'u-alice', 'personal', 'draft', 0, NULL, NULL, ${now - 50}, ${now - 50}),
            ('b-draft-bob', 'bob-private-notes', 'Bob Private Notes', 'Confidential internal notes', 'u-bob', 'personal', 'draft', 0, NULL, NULL, ${now - 40}, ${now - 40}),
            ('b-draft-carol', 'carol-secret-draft', 'Carol Unannounced Roadmap', 'Hidden draft subtitle', 'u-carol', 'personal', 'draft', 0, NULL, NULL, ${now - 30}, ${now - 30}),
            ('b-arch', 'archived-roadmap', 'Archived Internal Roadmap', 'Old internal plan', 'u-alice', 'personal', 'archived', 0, NULL, ${now - 600}, ${now - 700}, ${now - 600});

        INSERT INTO blog_tags (blog_id, tag) VALUES
            ('b-pub', 'release'),
            ('b-draft-alice', 'phoenix-launch'),
            ('b-draft-bob', 'internal-hr'),
            ('b-draft-carol', 'secret-roadmap'),
            ('b-arch', 'archive-tag');
    `);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

function req(search, params = {}) {
    const url = new URL(`https://blogs.elixpo.com${search}`);
    for (const [k, v] of Object.entries(params)) {
        url.searchParams.set(k, v);
    }
    return new Request(url.toString(), { method: "GET" });
}

async function callSearch(params) {
    const res = await searchBlogsGET(req("/api/search/blogs", params));
    assert.equal(res.status, 200);
    return res.json();
}

function slugs(body) {
    return (body.blogs || []).map((b) => b.slugid).sort();
}

function assertNoHiddenLeaks(rawText) {
    for (const secretNeedle of [
        "Secret Launch Draft",
        "Unannounced pricing and client names",
        "secret-launch-draft",
        "phoenix-launch",
        "Bob Private Notes",
        "Confidential internal notes",
        "internal-hr",
        "Carol Unannounced Roadmap",
        "Hidden draft subtitle",
        "Archived Internal Roadmap",
        "Old internal plan",
        "archive-tag",
    ]) {
        assert.ok(
            !rawText.includes(secretNeedle),
            `response must not leak non-public content: ${secretNeedle}`,
        );
    }
}

async function withUser(userId, callback) {
    process.env.SESSION_SECRET = "search-status-visibility-test-secret";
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

test(
    "anonymous is:draft and author + is:draft queries never return drafts",
    { skip },
    async () => {
        const { context } = setup();
        try {
            for (const params of [
                { q: "is:draft", fields: "slugid,slug,title,author,tags" },
                { q: "author:alice is:draft", fields: "slugid,slug,title,author,tags" },
                { q: "is:DRAFT sort:recent", fields: "tags" },
                { q: "is:draft tag:phoenix-launch" },
            ]) {
                const res = await searchBlogsGET(req("/api/search/blogs", params));
                assert.equal(res.status, 200);
                const raw = await res.text();
                assert.deepEqual(JSON.parse(raw).blogs, [], `expected [] for ${JSON.stringify(params)}`);
                assertNoHiddenLeaks(raw);
            }
        } finally {
            context.restore();
        }
    },
);

test(
    "explicit status parameter cannot return draft, archived, or trashed blogs",
    { skip },
    async () => {
        const { context } = setup();
        try {
            for (const params of [
                { q: "draft", status: "draft", fields: "tags" },
                { q: "notes", status: "draft" },
                { q: "roadmap", status: "archived", fields: "tags" },
                { q: "roadmap", status: "archived,unlisted", fields: "tags" },
                { q: "Trashed", status: "trashed" },
                { q: "is:draft", status: "published" },
                { q: "tag:phoenix-launch", status: "draft" },
                { q: "draft", status: "DRAFT" },
            ]) {
                const res = await searchBlogsGET(req("/api/search/blogs", params));
                assert.equal(res.status, 200);
                const raw = await res.text();
                assert.deepEqual(JSON.parse(raw).blogs, [], `expected [] for ${JSON.stringify(params)}`);
                assertNoHiddenLeaks(raw);
            }
        } finally {
            context.restore();
        }
    },
);

test(
    "mixed public and non-public status requests return only public statuses",
    { skip },
    async () => {
        const { context } = setup();
        try {
            const mixedStatusParam = await callSearch({
                q: "is:published",
                status: "draft,published",
                fields: "tags",
            });
            assert.deepEqual(slugs(mixedStatusParam), ["b-org-pub", "b-pub", "b-secret-pub"]);
            assert.ok(mixedStatusParam.blogs.every((b) => b.status === "published"));

            const mixedIs = await callSearch({ q: "is:draft is:published" });
            assert.deepEqual(slugs(mixedIs), ["b-org-pub", "b-pub", "b-secret-pub"]);
            assert.ok(mixedIs.blogs.every((b) => b.status === "published"));

            const mixedIsUnlisted = await callSearch({ q: "is:draft is:unlisted" });
            assert.deepEqual(slugs(mixedIsUnlisted), ["b-unl"]);
            assert.equal(mixedIsUnlisted.blogs[0].status, "unlisted");
        } finally {
            context.restore();
        }
    },
);

test(
    "authenticated non-author sessions cannot read other users drafts through blog search",
    { skip },
    async () => {
        const { context } = setup();
        try {
            await withUser("u-bob", async () => {
                const ownDrafts = await blogsListGET(req("/api/blogs/list", { status: "draft" }));
                assert.equal(ownDrafts.status, 200);
                assert.deepEqual(
                    (await ownDrafts.json()).blogs.map((b) => b.slugid),
                    ["b-draft-bob"],
                );

                for (const params of [
                    { q: "is:draft", fields: "tags" },
                    { q: "author:alice is:draft" },
                    { q: "roadmap", status: "archived" },
                    { q: "draft", status: "draft" },
                ]) {
                    const res = await searchBlogsGET(req("/api/search/blogs", params));
                    const raw = await res.text();
                    assert.equal(res.status, 200);
                    assert.deepEqual(JSON.parse(raw).blogs, []);
                    assertNoHiddenLeaks(raw);
                }
            });
        } finally {
            context.restore();
        }
    },
);

test(
    "public published and unlisted search, negated -is:draft, secret redaction, and org/deleted guards keep working",
    { skip },
    async () => {
        const { context } = setup();
        try {
            const byDefault = await callSearch({ q: "Post", fields: "tags" });
            assert.deepEqual(slugs(byDefault), ["b-org-pub", "b-pub", "b-secret-pub", "b-unl"]);
            assert.ok(
                byDefault.blogs.every((b) => ["published", "unlisted"].includes(b.status)),
            );

            const isPublished = await callSearch({ q: "is:published" });
            assert.deepEqual(slugs(isPublished), ["b-org-pub", "b-pub", "b-secret-pub"]);
            const secretRow = isPublished.blogs.find((b) => b.slugid === "b-secret-pub");
            assert.equal(secretRow.secret, 1);
            assert.equal(secretRow.author_id, undefined);
            assert.equal(secretRow.author_username, undefined);

            const isUnlisted = await callSearch({ q: "is:unlisted" });
            assert.deepEqual(slugs(isUnlisted), ["b-unl"]);

            const statusPublished = await callSearch({ q: "Post", status: "published" });
            assert.ok(statusPublished.blogs.every((b) => b.status === "published"));

            const statusUnlisted = await callSearch({ q: "Unlisted", status: "unlisted" });
            assert.deepEqual(slugs(statusUnlisted), ["b-unl"]);

            const negatedDraft = await callSearch({ q: "-is:draft" });
            assert.ok(negatedDraft.blogs.length >= 4);
            assert.ok(
                negatedDraft.blogs.every((b) =>
                    ["published", "unlisted"].includes(b.status),
                ),
            );
            assert.ok(!slugs(negatedDraft).includes("b-draft-alice"));
            assert.ok(slugs(negatedDraft).includes("b-unl"));

            const authorAlice = await callSearch({ q: "author:alice" });
            assert.deepEqual(slugs(authorAlice), ["b-pub", "b-unl"]);
            assert.ok(authorAlice.blogs.every((b) => b.author_username === "alice"));

            const byTag = await callSearch({ q: "tag:phoenix-launch" });
            assert.deepEqual(byTag.blogs, []);
            const publicTag = await callSearch({ q: "tag:release", fields: "tags" });
            assert.deepEqual(slugs(publicTag), ["b-pub"]);
            assert.deepEqual(publicTag.blogs[0].tags, ["release"]);
        } finally {
            context.restore();
        }
    },
);

test(
    "existing owner-only draft list and draft resolve guards remain intact",
    { skip },
    async () => {
        const { context } = setup();
        try {
            const listAnon = await blogsListGET(req("/api/blogs/list", { status: "draft" }));
            assert.equal(listAnon.status, 401);

            const resolveDraft = await resolveGET(
                req("/api/resolve", { name: "alice", slug: "secret-launch-draft" }),
            );
            assert.equal(resolveDraft.status, 404);

            await withUser("u-alice", async () => {
                const listOwner = await blogsListGET(req("/api/blogs/list", { status: "draft" }));
                assert.equal(listOwner.status, 200);
                const body = await listOwner.json();
                assert.deepEqual(
                    body.blogs.map((b) => b.slugid),
                    ["b-draft-alice"],
                );
            });
        } finally {
            context.restore();
        }
    },
);
