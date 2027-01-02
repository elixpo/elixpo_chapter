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
            ('u-other', 'other@example.com', 'other', 'Other');

        INSERT INTO blogs (id, slug, slugid, title, subtitle, content, excerpt, author_id, published_as, status, published_at, updated_at, created_at, deleted_at, pre_delete_status)
        VALUES
            ('b-trashed', 'trashed-post', 's-trashed', 'Trashed Post', 'sub', '[]', 'excerpt', 'u-owner', 'personal', 'trashed', ${now - 100}, ${now - 100}, ${now - 100}, ${now - 10}, 'published'),
            ('b-live', 'live-post', 's-live', 'Live Post', 'sub', '[]', 'excerpt', 'u-owner', 'personal', 'published', ${now - 100}, ${now - 100}, ${now - 100}, NULL, NULL);
    `);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, now, context };
}

async function asUser(userId, fn) {
    process.env.SESSION_SECRET = "trashed-publish-test-secret";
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

function request(url, body) {
    return new Request(`https://blogs.elixpo.com${url}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
}

function publishBody(slugid, overrides = {}) {
    return {
        slugid,
        title: "Recovered title",
        subtitle: "Recovered subtitle",
        tags: ["writing"],
        publishAs: "personal",
        editorContent: JSON.stringify([
            { id: "p1", type: "paragraph", content: [{ type: "text", text: "One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty." }] },
        ]),
        pageEmoji: "",
        coverUrl: null,
        coverPos: { x: 50, y: 50 },
        coverZoom: 1,
        status: "published",
        ...overrides,
    };
}

test("publish endpoint does not resurrect a trashed blog", { skip }, async () => {
    const { sqlite, context } = setup();
    try {
        const { POST } = await import("../app/api/blogs/publish/route.js");
        const res = await asUser("u-owner", () => POST(request("/api/blogs/publish", publishBody("b-trashed"))));
        const body = await res.json().catch(() => ({}));
        assert.equal(res.status, 404, JSON.stringify(body));

        const row = sqlite.prepare("SELECT status, deleted_at, pre_delete_status, title FROM blogs WHERE id = 'b-trashed'").get();
        assert.equal(row.status, "trashed");
        assert.equal(typeof row.deleted_at, "number");
        assert.equal(row.pre_delete_status, "published");
        assert.equal(row.title, "Trashed Post");

        const versions = sqlite.prepare("SELECT COUNT(*) AS c FROM blog_versions WHERE blog_id = 'b-trashed'").get().c;
        assert.equal(versions, 0);
        assert.equal(sqlite.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
        assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("draft autosave does not modify a trashed blog", { skip }, async () => {
    const { sqlite, context } = setup();
    try {
        const { POST } = await import("../app/api/blogs/draft/route.js");
        const res = await asUser("u-owner", () => POST(request("/api/blogs/draft", {
            slugid: "b-trashed",
            title: "Draft overwrite",
            subtitle: "nope",
            editorContent: JSON.stringify([{ id: "p1", type: "paragraph", content: [{ type: "text", text: "hello world" }] }]),
            publishAs: "personal",
        })));
        const body = await res.json().catch(() => ({}));
        assert.equal(res.status, 404, JSON.stringify(body));

        const row = sqlite.prepare("SELECT status, deleted_at, pre_delete_status, title FROM blogs WHERE id = 'b-trashed'").get();
        assert.equal(row.status, "trashed");
        assert.equal(typeof row.deleted_at, "number");
        assert.equal(row.pre_delete_status, "published");
        assert.equal(row.title, "Trashed Post");
        assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("publish endpoint still updates a live (non-trashed) blog", { skip }, async () => {
    const { sqlite, context } = setup();
    try {
        const { POST } = await import("../app/api/blogs/publish/route.js");
        const res = await asUser("u-owner", () => POST(request("/api/blogs/publish", publishBody("b-live", { title: "Updated Live" }))));
        const body = await res.json().catch(() => ({}));
        assert.equal(res.status, 200, JSON.stringify(body));

        const row = sqlite.prepare("SELECT status, deleted_at, title FROM blogs WHERE id = 'b-live'").get();
        assert.equal(row.status, "published");
        assert.equal(row.deleted_at, null);
        assert.equal(row.title, "Updated Live");
        assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
        context.restore();
        sqlite.close();
    }
});
