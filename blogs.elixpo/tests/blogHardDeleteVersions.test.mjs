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

function seed(sqlite) {
    const now = Math.floor(Date.now() / 1000);
    sqlite.exec(`
        INSERT INTO users (id, email, username, display_name) VALUES
            ('u-owner', 'owner@example.com', 'owner', 'Owner');
        INSERT INTO blogs (id, slug, slugid, title, subtitle, content, excerpt, author_id, published_as, status, published_at, updated_at, created_at, deleted_at)
        VALUES
            ('b1', 'post-one', 's1', 'Post One', 'sub', '[]', 'excerpt', 'u-owner', 'personal', 'published', ${now}, ${now}, ${now}, NULL),
            ('b2', 'post-two', 's2', 'Post Two', 'sub', '[]', 'excerpt', 'u-owner', 'personal', 'published', ${now}, ${now}, ${now}, NULL);
        INSERT INTO blog_versions (id, blog_id, content, label, created_by, created_at) VALUES
            ('v1-a', 'b1', 'lz1:one-a', 'autosave', 'u-owner', ${now - 10}),
            ('v1-b', 'b1', 'lz1:one-b', 'published', 'u-owner', ${now}),
            ('v2-a', 'b2', 'lz1:two-a', 'autosave', 'u-owner', ${now - 10});
    `);
}

async function asUser(userId, fn) {
    process.env.SESSION_SECRET = "versions-delete-test-secret";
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

test("web hard delete removes blog_versions rows for the deleted blog", { skip }, async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    seed(sqlite);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    try {
        const { DELETE } = await import("../app/api/blogs/[slugid]/route.js");
        const req = new Request("https://blogs.elixpo.com/api/blogs/b1", { method: "DELETE" });
        const res = await asUser("u-owner", () => DELETE(req, { params: Promise.resolve({ slugid: "b1" }) }));
        const body = await res.json().catch(() => ({}));
        assert.equal(res.status, 200, JSON.stringify(body));

        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM blogs WHERE id = 'b1'").get().c, 0);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM blog_versions WHERE blog_id = 'b1'").get().c, 0);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM blog_versions WHERE blog_id = 'b2'").get().c, 1);
        assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("moderation takedown removes blog_versions rows for the deleted blog", { skip }, async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    seed(sqlite);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    const prev = process.env.MODERATION_SECRET;
    process.env.MODERATION_SECRET = "mod-secret";
    try {
        const { POST } = await import("../app/api/moderation/action/route.js");
        const req = new Request("https://blogs.elixpo.com/api/moderation/action", {
            method: "POST",
            headers: { "content-type": "application/json", "x-moderation-secret": "mod-secret" },
            body: JSON.stringify({ action: "takedown", blogId: "b2" }),
        });
        const res = await POST(req);
        const body = await res.json().catch(() => ({}));
        assert.equal(res.status, 200, JSON.stringify(body));

        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM blogs WHERE id = 'b2'").get().c, 0);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM blog_versions WHERE blog_id = 'b2'").get().c, 0);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM blog_versions WHERE blog_id = 'b1'").get().c, 2);
        assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
        if (prev === undefined) delete process.env.MODERATION_SECRET;
        else process.env.MODERATION_SECRET = prev;
        context.restore();
        sqlite.close();
    }
});
