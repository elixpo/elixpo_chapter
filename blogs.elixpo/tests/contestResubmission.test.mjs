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
const PAT = `lix_pat_contest_resubmit_${"c".repeat(24)}`;

function applyMigrations(sqlite) {
    sqlite.exec("PRAGMA foreign_keys = ON;");
    const dir = path.join(process.cwd(), "migrations");
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
        sqlite.exec(fs.readFileSync(path.join(dir, file), "utf8"));
    }
}

function insertBlog(sqlite, { id, title, excerpt = "", tag = "fiction" }) {
    const now = Math.floor(Date.now() / 1000);
    const content = compressBlogContent([{ id: `${id}-p`, type: "paragraph", content: [{ type: "text", text: `${title} body text` }] }]);
    sqlite.prepare(`
        INSERT INTO blogs (id, slugid, slug, title, subtitle, excerpt, content, author_id, published_as,
            status, secret, read_time_minutes, created_at, updated_at, published_at)
        VALUES (?, ?, ?, ?, '', ?, ?, 'u-author', 'personal', 'published', 0, 3, ?, ?, ?)
    `).run(id, id, `${id}-slug`, title, excerpt, content, now - 600, now - 100, now - 100);
    if (tag) sqlite.prepare("INSERT INTO blog_tags (blog_id, tag) VALUES (?, ?)").run(id, tag);
}

function setup() {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const now = Math.floor(Date.now() / 1000);
    sqlite.exec(`
        INSERT INTO users (id, email, username, display_name) VALUES
            ('u-org', 'org@example.com', 'organizer', 'Organizer'),
            ('u-author', 'author@example.com', 'author', 'Author'),
            ('u-other', 'other@example.com', 'other', 'Other');
    `);
    sqlite.prepare(`
        INSERT INTO contests (id, organizer_id, slug, title, status, starts_at, submissions_close_at,
            judging_closes_at, required_topics, allowed_targets, per_author_limit, created_at, updated_at)
        VALUES ('c-1', 'u-org', 'contest-live', 'Live Contest', 'live', ?, ?, ?, '[]', '["personal"]', 1, ?, ?)
    `).run(now - 1800, now + 3600, now + 7200, now - 7200, now - 7200);
    insertBlog(sqlite, { id: "b-1", title: "Story One", excerpt: "First excerpt" });
    insertBlog(sqlite, { id: "b-2", title: "Story Two", excerpt: "Second excerpt" });
    insertBlog(sqlite, { id: "b-3", title: "Story Three", excerpt: "Third excerpt" });
    sqlite.prepare(`
        INSERT INTO api_personal_access_tokens (id, user_id, name, token_prefix, token_hash, scopes, resource_type)
        VALUES ('pat-author', 'u-author', 'Contest test', ?, ?, ?, 'personal')
    `).run(PAT.slice(0, 12), createHash("sha256").update(PAT).digest("hex"), JSON.stringify(["lixblogs:blog:read", "lixblogs:blog:write"]));
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

async function webRoutes() {
    const { GET, POST, DELETE } = await import("../app/api/contests/[slug]/submissions/route.js");
    return { GET, POST, DELETE };
}

async function v1Routes() {
    const { GET, POST, DELETE } = await import("../app/api/v1/contests/[id]/submissions/route.js");
    return { GET, POST, DELETE };
}

const webParams = { params: Promise.resolve({ slug: "contest-live" }) };
const v1Params = { params: Promise.resolve({ id: "c-1" }) };

function jsonReq(pathname, method, body) {
    return new Request(`https://blogs.elixpo.com${pathname}`, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
}

function v1Req(pathname, method, body) {
    return new Request(`https://blogs.elixpo.com${pathname}`, {
        method,
        headers: {
            Authorization: `Bearer ${PAT}`,
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
}

async function asUser(userId, fn) {
    process.env.SESSION_SECRET = "contest-resubmission-test-secret";
    const previous = globalThis[COOKIES];
    const cookie = await signSession({ userId, sessionExpiresAt: Date.now() + 3600_000 });
    globalThis[COOKIES] = new Map([["lixblogs_session", { value: cookie }]]);
    try {
        return await fn();
    } finally {
        if (previous === undefined) delete globalThis[COOKIES];
        else globalThis[COOKIES] = previous;
    }
}

function assertForeignKeysClean(sqlite) {
    assert.equal(sqlite.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
    assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
}

test("web: withdrawing and resubmitting a story reactivates it with a fresh frozen snapshot", { skip }, async () => {
    const routes = await webRoutes();
    const { sqlite, context } = setup();
    try {
        const created = await asUser("u-author", () => routes.POST(
            jsonReq("/api/contests/contest-live/submissions", "POST", { blogId: "b-1" }),
            webParams,
        ));
        assert.equal(created.status, 201);
        const createdBody = await created.json();
        assert.ok(createdBody.id);

        const initialList = await routes.GET(jsonReq("/api/contests/contest-live/submissions", "GET"), webParams);
        assert.equal((await initialList.json()).submissions.length, 1);

        const withdrawn = await asUser("u-author", () => routes.DELETE(
            jsonReq(`/api/contests/contest-live/submissions?submissionId=${encodeURIComponent(createdBody.id)}`, "DELETE"),
            webParams,
        ));
        assert.equal(withdrawn.status, 200);
        assert.equal(sqlite.prepare("SELECT withdrawn_at FROM contest_submissions WHERE id = ?").get(createdBody.id).withdrawn_at !== null, true);

        const afterWithdrawList = await routes.GET(jsonReq("/api/contests/contest-live/submissions", "GET"), webParams);
        assert.equal((await afterWithdrawList.json()).submissions.length, 0);

        const editedAt = Math.floor(Date.now() / 1000);
        sqlite.prepare("UPDATE blogs SET title = ?, excerpt = ?, updated_at = ? WHERE id = 'b-1'").run("Story One (Revised)", "Revised excerpt", editedAt + 10);
        sqlite.prepare("INSERT INTO blog_tags (blog_id, tag) VALUES ('b-1', 'revised')").run();

        const resubmitted = await asUser("u-author", () => routes.POST(
            jsonReq("/api/contests/contest-live/submissions", "POST", { blogId: "b-1" }),
            webParams,
        ));
        assert.equal(resubmitted.status, 201);
        const resubmittedBody = await resubmitted.json();
        assert.equal(resubmittedBody.id, createdBody.id);
        assert.equal(resubmittedBody.frozenAt, editedAt + 10);

        const rows = sqlite.prepare("SELECT * FROM contest_submissions WHERE contest_id = 'c-1' AND blog_id = 'b-1'").all();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].withdrawn_at, null);
        assert.equal(rows[0].blog_updated_at, editedAt + 10);

        const listAfter = await routes.GET(jsonReq("/api/contests/contest-live/submissions", "GET"), webParams);
        const listed = (await listAfter.json()).submissions;
        assert.equal(listed.length, 1);
        assert.equal(listed[0].title, "Story One (Revised)");
        assert.equal(listed[0].excerpt, "Revised excerpt");
        assert.ok(listed[0].tags.includes("revised"));
        assert.equal(listed[0].withdrawnAt, null);
        assertForeignKeysClean(sqlite);
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("web: duplicate active submission still returns 409 and preserves the frozen snapshot", { skip }, async () => {
    const routes = await webRoutes();
    const { sqlite, context } = setup();
    try {
        sqlite.prepare("UPDATE contests SET per_author_limit = 5 WHERE id = 'c-1'").run();
        const created = await asUser("u-author", () => routes.POST(
            jsonReq("/api/contests/contest-live/submissions", "POST", { blogId: "b-1" }),
            webParams,
        ));
        assert.equal(created.status, 201);
        const createdBody = await created.json();

        sqlite.prepare("UPDATE blogs SET title = 'Unsubmitted Edit', updated_at = updated_at + 50 WHERE id = 'b-1'").run();

        const duplicate = await asUser("u-author", () => routes.POST(
            jsonReq("/api/contests/contest-live/submissions", "POST", { blogId: "b-1" }),
            webParams,
        ));
        assert.equal(duplicate.status, 409);
        assert.equal((await duplicate.json()).error, "This blog is already submitted");

        const list = await routes.GET(jsonReq("/api/contests/contest-live/submissions", "GET"), webParams);
        const listed = (await list.json()).submissions;
        assert.equal(listed.length, 1);
        assert.equal(listed[0].id, createdBody.id);
        assert.equal(listed[0].title, "Story One");
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM contest_submissions WHERE contest_id = 'c-1'").get().n, 1);
        assertForeignKeysClean(sqlite);
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("withdraw and resubmit work across web and API v1 surfaces", { skip }, async () => {
    const web = await webRoutes();
    const v1 = await v1Routes();
    const { sqlite, context } = setup();
    try {
        const viaV1 = await v1.POST(v1Req("/api/v1/contests/c-1/submissions", "POST", { blogId: "b-1" }), v1Params);
        assert.equal(viaV1.status, 201);
        const viaV1Body = (await viaV1.json()).data;
        assert.equal(viaV1Body.blogId, "b-1");

        const withdrawV1 = await v1.DELETE(v1Req(`/api/v1/contests/c-1/submissions?submissionId=${encodeURIComponent(viaV1Body.id)}`, "DELETE"), v1Params);
        assert.equal(withdrawV1.status, 200);

        const resubmitWeb = await asUser("u-author", () => web.POST(
            jsonReq("/api/contests/contest-live/submissions", "POST", { blogId: "b-1" }),
            webParams,
        ));
        assert.equal(resubmitWeb.status, 201);
        const resubmitWebId = (await resubmitWeb.json()).id;
        assert.equal(resubmitWebId, viaV1Body.id);

        const withdrawWeb = await asUser("u-author", () => web.DELETE(
            jsonReq(`/api/contests/contest-live/submissions?submissionId=${encodeURIComponent(resubmitWebId)}`, "DELETE"),
            webParams,
        ));
        assert.equal(withdrawWeb.status, 200);

        const resubmitV1 = await v1.POST(v1Req("/api/v1/contests/c-1/submissions", "POST", { blogId: "b-1" }), v1Params);
        assert.equal(resubmitV1.status, 201);
        assert.equal((await resubmitV1.json()).data.id, viaV1Body.id);

        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM contest_submissions WHERE contest_id = 'c-1' AND blog_id = 'b-1' AND withdrawn_at IS NULL").get().n, 1);
        assertForeignKeysClean(sqlite);
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("v1: withdrawing and resubmitting refreshes snapshot; active duplicate returns already_submitted", { skip }, async () => {
    const v1 = await v1Routes();
    const { sqlite, context } = setup();
    try {
        sqlite.prepare("UPDATE contests SET per_author_limit = 5 WHERE id = 'c-1'").run();
        const created = await v1.POST(v1Req("/api/v1/contests/c-1/submissions", "POST", { blogId: "b-1" }), v1Params);
        assert.equal(created.status, 201);
        const submissionId = (await created.json()).data.id;

        const duplicate = await v1.POST(v1Req("/api/v1/contests/c-1/submissions", "POST", { blogId: "b-1" }), v1Params);
        assert.equal(duplicate.status, 409);
        assert.equal((await duplicate.json()).error.code, "already_submitted");

        const withdrawn = await v1.DELETE(v1Req(`/api/v1/contests/c-1/submissions?submissionId=${encodeURIComponent(submissionId)}`, "DELETE"), v1Params);
        assert.equal(withdrawn.status, 200);

        sqlite.prepare("UPDATE blogs SET title = 'V1 Revised Story', updated_at = updated_at + 25 WHERE id = 'b-1'").run();
        const resubmitted = await v1.POST(v1Req("/api/v1/contests/c-1/submissions", "POST", { blogId: "b-1" }), v1Params);
        assert.equal(resubmitted.status, 201);
        assert.equal((await resubmitted.json()).data.id, submissionId);

        const list = await v1.GET(v1Req("/api/v1/contests/c-1/submissions", "GET"), v1Params);
        assert.equal(list.status, 200);
        const entries = (await list.json()).data;
        assert.equal(entries.length, 1);
        assert.equal(entries[0].title, "V1 Revised Story");
        assert.equal(entries[0].withdrawnAt, null);
        assertForeignKeysClean(sqlite);
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("resubmitting a withdrawn entry still enforces per_author_limit and ownership", { skip }, async () => {
    const routes = await webRoutes();
    const { sqlite, context } = setup();
    try {
        sqlite.prepare("UPDATE contests SET per_author_limit = 2 WHERE id = 'c-1'").run();
        for (const blogId of ["b-1", "b-2"]) {
            const res = await asUser("u-author", () => routes.POST(
                jsonReq("/api/contests/contest-live/submissions", "POST", { blogId }),
                webParams,
            ));
            assert.equal(res.status, 201);
        }

        const rowB1 = sqlite.prepare("SELECT id FROM contest_submissions WHERE contest_id = 'c-1' AND blog_id = 'b-1'").get();
        const withdrawB1 = await asUser("u-author", () => routes.DELETE(
            jsonReq(`/api/contests/contest-live/submissions?submissionId=${encodeURIComponent(rowB1.id)}`, "DELETE"),
            webParams,
        ));
        assert.equal(withdrawB1.status, 200);

        const addB3 = await asUser("u-author", () => routes.POST(
            jsonReq("/api/contests/contest-live/submissions", "POST", { blogId: "b-3" }),
            webParams,
        ));
        assert.equal(addB3.status, 201);

        const overLimit = await asUser("u-author", () => routes.POST(
            jsonReq("/api/contests/contest-live/submissions", "POST", { blogId: "b-1" }),
            webParams,
        ));
        assert.equal(overLimit.status, 409);
        assert.equal((await overLimit.json()).error, "Submission limit reached");
        assert.equal(sqlite.prepare("SELECT withdrawn_at IS NOT NULL AS w FROM contest_submissions WHERE id = ?").get(rowB1.id).w, 1);

        const notOwner = await asUser("u-other", () => routes.POST(
            jsonReq("/api/contests/contest-live/submissions", "POST", { blogId: "b-1" }),
            webParams,
        ));
        assert.equal(notOwner.status, 404);
        assertForeignKeysClean(sqlite);
    } finally {
        context.restore();
        sqlite.close();
    }
});
