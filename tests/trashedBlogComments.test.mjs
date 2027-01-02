import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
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
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
        sqlite.exec(fs.readFileSync(path.join(dir, file), "utf8"));
    }
}

function setup() {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const now = Math.floor(Date.now() / 1000);
    sqlite.exec(`
        INSERT INTO users (id, email, username, display_name) VALUES
            ('u-owner', 'owner@example.com', 'owner', 'Owner'),
            ('u-commenter', 'commenter@example.com', 'commenter', 'Commenter'),
            ('u-outsider', 'outsider@example.com', 'outsider', 'Outsider');

        INSERT INTO blogs (id, slug, slugid, title, subtitle, content, excerpt, author_id, published_as, status, published_at, updated_at, created_at, deleted_at, pre_delete_status, comment_count)
        VALUES
            ('b-trashed', 'trashed-post', 's-trashed', 'Trashed Post', 'sub', '[]', 'excerpt', 'u-owner', 'personal', 'trashed', ${now - 100}, ${now - 100}, ${now - 100}, ${now - 10}, 'published', 1),
            ('b-live', 'live-post', 's-live', 'Live Post', 'sub', '[]', 'excerpt', 'u-owner', 'personal', 'published', ${now - 100}, ${now - 100}, ${now - 100}, NULL, NULL, 1);

        INSERT INTO comments (id, blog_id, user_id, content, created_at, updated_at) VALUES
            ('c-trashed', 'b-trashed', 'u-commenter', 'original trashed comment', ${now - 50}, ${now - 50}),
            ('c-live', 'b-live', 'u-commenter', 'original live comment', ${now - 50}, ${now - 50});
    `);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

async function asUser(userId, fn) {
    process.env.SESSION_SECRET = "trashed-comments-test-secret";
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

test("comment edit is rejected for a soft-deleted blog", { skip }, async () => {
    const { sqlite, context } = setup();
    try {
        const { PUT } = await import("../app/api/blogs/[slugid]/comments/[commentId]/route.js");
        const req = new Request("https://blogs.elixpo.com/api/blogs/b-trashed/comments/c-trashed", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ content: "edited while trashed" }),
        });
        const res = await asUser("u-commenter", () => PUT(req, { params: Promise.resolve({ slugid: "b-trashed", commentId: "c-trashed" }) }));
        const body = await res.json().catch(() => ({}));
        assert.equal(res.status, 404, JSON.stringify(body));

        const row = sqlite.prepare("SELECT content FROM comments WHERE id = 'c-trashed'").get();
        assert.equal(row.content, "original trashed comment");
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("comment delete is rejected for a soft-deleted blog", { skip }, async () => {
    const { sqlite, context } = setup();
    try {
        const { DELETE } = await import("../app/api/blogs/[slugid]/comments/[commentId]/route.js");
        const req = new Request("https://blogs.elixpo.com/api/blogs/b-trashed/comments/c-trashed", { method: "DELETE" });
        const res = await asUser("u-commenter", () => DELETE(req, { params: Promise.resolve({ slugid: "b-trashed", commentId: "c-trashed" }) }));
        const body = await res.json().catch(() => ({}));
        assert.equal(res.status, 404, JSON.stringify(body));

        const row = sqlite.prepare("SELECT content FROM comments WHERE id = 'c-trashed'").get();
        assert.equal(row.content, "original trashed comment");
        assert.equal(sqlite.prepare("SELECT comment_count FROM blogs WHERE id = 'b-trashed'").get().comment_count, 1);
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("comment edit and delete still work on a live blog", { skip }, async () => {
    const { sqlite, context } = setup();
    try {
        const { PUT, DELETE } = await import("../app/api/blogs/[slugid]/comments/[commentId]/route.js");

        const putReq = new Request("https://blogs.elixpo.com/api/blogs/b-live/comments/c-live", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ content: "edited live comment" }),
        });
        const putRes = await asUser("u-commenter", () => PUT(putReq, { params: Promise.resolve({ slugid: "b-live", commentId: "c-live" }) }));
        assert.equal(putRes.status, 200, JSON.stringify(await putRes.json().catch(() => ({}))));
        assert.equal(sqlite.prepare("SELECT content FROM comments WHERE id = 'c-live'").get().content, "edited live comment");

        const delReq = new Request("https://blogs.elixpo.com/api/blogs/b-live/comments/c-live", { method: "DELETE" });
        const delRes = await asUser("u-commenter", () => DELETE(delReq, { params: Promise.resolve({ slugid: "b-live", commentId: "c-live" }) }));
        assert.equal(delRes.status, 200, JSON.stringify(await delRes.json().catch(() => ({}))));
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM comments WHERE id = 'c-live'").get().c, 0);
    } finally {
        context.restore();
        sqlite.close();
    }
});
