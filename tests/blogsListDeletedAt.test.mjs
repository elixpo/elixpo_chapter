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

        INSERT INTO blogs (id, slug, slugid, title, author_id, published_as, status, published_at, updated_at, created_at, deleted_at, pre_delete_status)
        VALUES
            ('b-pub', 'pub', 's-pub', 'Published', 'u-owner', 'personal', 'published', ${now - 100}, ${now - 100}, ${now - 100}, NULL, NULL),
            ('b-draft', 'draft', 's-draft', 'Draft', 'u-owner', 'personal', 'draft', NULL, ${now - 90}, ${now - 90}, NULL, NULL),
            ('b-unlisted', 'unlisted', 's-unlisted', 'Unlisted', 'u-owner', 'personal', 'unlisted', ${now - 80}, ${now - 80}, ${now - 80}, NULL, NULL),
            ('b-trashed', 'trashed', 's-trashed', 'Trashed', 'u-owner', 'personal', 'trashed', ${now - 70}, ${now - 70}, ${now - 70}, ${now - 10}, 'published'),
            ('b-other', 'other', 's-other', 'Other User', 'u-other', 'personal', 'published', ${now - 60}, ${now - 60}, ${now - 60}, NULL, NULL);
    `);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, now, context };
}

async function asUser(userId, fn) {
    process.env.SESSION_SECRET = "blogs-list-deleted-test-secret";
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

function request(url) {
    return new Request(`https://blogs.elixpo.com${url}`);
}

async function list(url, userId = "u-owner") {
    const { GET } = await import("../app/api/blogs/list/route.js");
    return asUser(userId, async () => {
        const res = await GET(request(url));
        assert.equal(res.status, 200);
        return res.json();
    });
}

function assertForeignKeysClean(sqlite) {
    assert.equal(sqlite.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
    assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
}

test("owner blogs list excludes soft-deleted posts from the default view", { skip }, async () => {
    const { sqlite, context } = setup();
    try {
        const data = await list("/api/blogs/list");
        const ids = data.blogs.map((b) => b.id).sort();
        assert.deepEqual(ids, ["b-draft", "b-pub", "b-unlisted"]);
        assert.ok(data.blogs.every((b) => b.deleted_at == null));
        assertForeignKeysClean(sqlite);
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("owner blogs list excludes soft-deleted posts from status-filtered views", { skip }, async () => {
    const { sqlite, context } = setup();
    try {
        const published = await list("/api/blogs/list?status=published");
        assert.deepEqual(published.blogs.map((b) => b.id), ["b-pub"]);

        const draft = await list("/api/blogs/list?status=draft");
        assert.deepEqual(draft.blogs.map((b) => b.id), ["b-draft"]);

        const unlisted = await list("/api/blogs/list?status=unlisted");
        assert.deepEqual(unlisted.blogs.map((b) => b.id), ["b-unlisted"]);

        const trashed = await list("/api/blogs/list?status=trashed");
        assert.deepEqual(trashed.blogs, []);
        assertForeignKeysClean(sqlite);
    } finally {
        context.restore();
        sqlite.close();
    }
});
