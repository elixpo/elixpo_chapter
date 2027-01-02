import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import test from "node:test";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { signSession } = await import("../lib/auth.js");
const { compressBlogContent } = await import("../lib/compress.js");

let DatabaseSync;
try {
    ({ DatabaseSync } = await import("node:sqlite"));
} catch {}
const skip = !DatabaseSync && "node:sqlite is not available on this runtime";

const COOKIES = Symbol.for("lixblogs.test.cookies");
const AUTHOR_PAT = `lix_pat_cauthor_${"c".repeat(32)}`;
const ORGANIZER_PAT = `lix_pat_cjudge_${"c".repeat(32)}`;

function applyMigrations(sqlite) {
    sqlite.exec("PRAGMA foreign_keys = ON;");
    const dir = path.join(process.cwd(), "migrations");
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
        sqlite.exec(fs.readFileSync(path.join(dir, file), "utf8"));
    }
}

function insertBlog(sqlite, { id, title, publishedAs = "personal", deletedAt = null }) {
    const now = Math.floor(Date.now() / 1000);
    const content = compressBlogContent([{ id: `${id}-p`, type: "paragraph", content: [{ type: "text", text: `${title} body text` }] }]);
    sqlite.prepare(`
        INSERT INTO blogs (id, slugid, slug, title, subtitle, excerpt, content, author_id, published_as,
            status, secret, read_time_minutes, created_at, updated_at, published_at, deleted_at)
        VALUES (?, ?, ?, ?, '', ?, ?, 'u-author', ?, 'published', 0, 3, ?, ?, ?, ?)
    `).run(id, id, `${id}-slug`, title, `${title} excerpt`, content, publishedAs, now - 600, now - 100, now - 100, deletedAt);
    sqlite.prepare("INSERT INTO blog_tags (blog_id, tag) VALUES (?, ?)").run(id, "fiction");
}

function setup({ submitAll = false } = {}) {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const now = Math.floor(Date.now() / 1000);
    sqlite.exec(`
        INSERT INTO users (id, email, username, display_name) VALUES
            ('u-org', 'org@example.com', 'organizer', 'Organizer'),
            ('u-author', 'author@example.com', 'author', 'Author'),
            ('u-other', 'other@example.com', 'other', 'Other');
        INSERT INTO orgs (id, slug, name, owner_id, visibility) VALUES
            ('org-priv', 'secret-team', 'Secret Team', 'u-other', 'private'),
            ('org-pub', 'open-team', 'Open Team', 'u-other', 'public');
    `);
    sqlite.prepare(`
        INSERT INTO contests (id, organizer_id, slug, title, status, starts_at, submissions_close_at,
            judging_closes_at, required_topics, allowed_targets, per_author_limit, created_at, updated_at)
        VALUES ('c-1', 'u-org', 'contest-live', 'Live Contest', 'live', ?, ?, ?, '[]',
            '["personal","org:org-priv","org:org-pub"]', 10, ?, ?)
    `).run(now - 1800, now + 3600, now + 7200, now - 7200, now - 7200);
    insertBlog(sqlite, { id: "b-personal", title: "Personal Story" });
    insertBlog(sqlite, { id: "b-org-priv", title: "Private Org Story", publishedAs: "org:org-priv" });
    insertBlog(sqlite, { id: "b-org-pub", title: "Public Org Story", publishedAs: "org:org-pub" });
    insertBlog(sqlite, { id: "b-trashed", title: "Trashed Story", deletedAt: now - 30 });
    if (submitAll) {
        const insert = sqlite.prepare(`
            INSERT INTO contest_submissions (id, contest_id, blog_id, author_id, snapshot_content,
                snapshot_metadata, blog_updated_at, submitted_at)
            VALUES (?, 'c-1', ?, 'u-author', ?, ?, ?, ?)
        `);
        for (const [id, title] of [
            ["b-personal", "Personal Story"],
            ["b-org-priv", "Private Org Story"],
            ["b-org-pub", "Public Org Story"],
            ["b-trashed", "Trashed Story"],
        ]) {
            insert.run(
                `s-${id}`, id, compressBlogContent([]),
                JSON.stringify({ title, subtitle: `${title} subtitle`, excerpt: `${title} excerpt` }),
                now - 100, now - 50,
            );
        }
    }
    sqlite.prepare(`
        INSERT INTO api_personal_access_tokens (id, user_id, name, token_prefix, token_hash, scopes, resource_type)
        VALUES ('pat-author', 'u-author', 'Contest submit', ?, ?, ?, 'personal'),
               ('pat-org', 'u-org', 'Contest judge', ?, ?, ?, 'personal')
    `).run(
        AUTHOR_PAT.slice(0, 12), createHash("sha256").update(AUTHOR_PAT).digest("hex"),
        JSON.stringify(["lixblogs:blog:read", "lixblogs:blog:write"]),
        ORGANIZER_PAT.slice(0, 12), createHash("sha256").update(ORGANIZER_PAT).digest("hex"),
        JSON.stringify(["lixblogs:blog:read"]),
    );
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

const webParams = { params: Promise.resolve({ slug: "contest-live" }) };
const v1Params = { params: Promise.resolve({ id: "c-1" }) };

function webReq(pathname, method = "GET", body) {
    return new Request(`https://blogs.elixpo.com${pathname}`, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
}

function v1Req(token, pathname, method = "GET", body) {
    return new Request(`https://blogs.elixpo.com${pathname}`, {
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
}

async function asUser(userId, fn) {
    process.env.SESSION_SECRET = "contest-private-org-test-secret";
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

test("public contest listings hide private-org and trashed submissions while judges still see all", { skip }, async () => {
    const web = await import("../app/api/contests/[slug]/submissions/route.js");
    const v1 = await import("../app/api/v1/contests/[id]/submissions/route.js");
    const { context } = setup({ submitAll: true });
    try {
        const publicWeb = await web.GET(webReq("/api/contests/contest-live/submissions"), webParams);
        assert.equal(publicWeb.status, 200);
        const webIds = (await publicWeb.json()).submissions.map((s) => s.blogId).sort();
        assert.deepEqual(webIds, ["b-org-pub", "b-personal"]);

        const publicV1 = await v1.GET(v1Req(AUTHOR_PAT, "/api/v1/contests/c-1/submissions"), v1Params);
        assert.equal(publicV1.status, 200);
        const v1Ids = (await publicV1.json()).data.map((s) => s.blogId).sort();
        assert.deepEqual(v1Ids, ["b-org-pub", "b-personal"]);

        const judgeWeb = await asUser("u-org", () => web.GET(webReq("/api/contests/contest-live/submissions"), webParams));
        assert.equal(judgeWeb.status, 200);
        const judgeWebIds = (await judgeWeb.json()).submissions.map((s) => s.blogId).sort();
        assert.deepEqual(judgeWebIds, ["b-org-priv", "b-org-pub", "b-personal", "b-trashed"]);

        const judgeV1 = await v1.GET(v1Req(ORGANIZER_PAT, "/api/v1/contests/c-1/submissions?snapshot=true"), v1Params);
        assert.equal(judgeV1.status, 200);
        const judgeV1Ids = (await judgeV1.json()).data.map((s) => s.blogId).sort();
        assert.deepEqual(judgeV1Ids, ["b-org-priv", "b-org-pub", "b-personal", "b-trashed"]);
    } finally {
        context.restore();
    }
});

test("private-org stories cannot be submitted to public contests on web or v1", { skip }, async () => {
    const web = await import("../app/api/contests/[slug]/submissions/route.js");
    const v1 = await import("../app/api/v1/contests/[id]/submissions/route.js");
    const { sqlite, context } = setup();
    try {
        const webPrivate = await asUser("u-author", () => web.POST(
            webReq("/api/contests/contest-live/submissions", "POST", { blogId: "b-org-priv" }),
            webParams,
        ));
        assert.equal(webPrivate.status, 404);

        const v1Private = await v1.POST(
            v1Req(AUTHOR_PAT, "/api/v1/contests/c-1/submissions", "POST", { blogId: "b-org-priv" }),
            v1Params,
        );
        assert.equal(v1Private.status, 404);
        assert.equal((await v1Private.json()).error.code, "blog_not_found");
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM contest_submissions").get().n, 0);

        const webPublicOrg = await asUser("u-author", () => web.POST(
            webReq("/api/contests/contest-live/submissions", "POST", { blogId: "b-org-pub" }),
            webParams,
        ));
        assert.equal(webPublicOrg.status, 201);

        const v1Personal = await v1.POST(
            v1Req(AUTHOR_PAT, "/api/v1/contests/c-1/submissions", "POST", { blogId: "b-personal" }),
            v1Params,
        );
        assert.equal(v1Personal.status, 201);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM contest_submissions").get().n, 2);
    } finally {
        context.restore();
    }
});
