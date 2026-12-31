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
            ('u-owner', 'owner@example.com', 'owner', 'Owner'),
            ('u-author', 'author@example.com', 'author', 'Author'),
            ('u-other', 'other@example.com', 'other', 'Other');

        INSERT INTO blogs (id, slugid, slug, title, author_id, published_as, status, secret, deleted_at, created_at, updated_at, published_at)
        VALUES ('b-1', 'slugid-b1', 'post-one', 'Post One', 'u-author', 'personal', 'published', 0, NULL, ${now - 100}, ${now - 100}, ${now - 100});

        INSERT INTO bookmark_collections (id, user_id, name, slug, visibility, created_at, updated_at)
        VALUES ('c-1', 'u-owner', 'Reading List', 'reading-list', 'public', ${now - 50}, ${now - 50});

        INSERT INTO curated_collection_entries (collection_id, blog_id, added_by, position, curator_note, category, added_at, updated_at)
        VALUES ('c-1', 'b-1', 'u-owner', 0, '', '', ${now - 40}, ${now - 40});
    `);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

function req(url) {
    return new Request(`https://blogs.elixpo.com${url}`, { method: "DELETE" });
}

async function withSession(userId, callback) {
    process.env.SESSION_SECRET = "curated-collection-removal-test-secret";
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
    "collection owner can remove an entry by blog id",
    { skip },
    async () => {
        const { DELETE } = await import("../app/api/library/collections/[id]/entries/route.js");
        const { sqlite, context } = setup();
        try {
            const res = await withSession("u-owner", () =>
                DELETE(req("/api/library/collections/c-1/entries?blogId=b-1"), { params: Promise.resolve({ id: "c-1" }) }),
            );
            assert.equal(res.status, 200);
            assert.deepEqual(await res.json(), { ok: true });
            assert.equal(
                sqlite.prepare("SELECT COUNT(*) AS n FROM curated_collection_entries WHERE collection_id = 'c-1' AND blog_id = 'b-1'").get().n,
                0,
            );
        } finally {
            context.restore();
        }
    },
);

test(
    "collection owner can remove an entry by slugid",
    { skip },
    async () => {
        const { DELETE } = await import("../app/api/library/collections/[id]/entries/route.js");
        const { sqlite, context } = setup();
        try {
            const res = await withSession("u-owner", () =>
                DELETE(req("/api/library/collections/c-1/entries?blogId=slugid-b1"), { params: Promise.resolve({ id: "c-1" }) }),
            );
            assert.equal(res.status, 200);
            assert.deepEqual(await res.json(), { ok: true });
            assert.equal(
                sqlite.prepare("SELECT COUNT(*) AS n FROM curated_collection_entries WHERE collection_id = 'c-1' AND blog_id = 'b-1'").get().n,
                0,
            );
        } finally {
            context.restore();
        }
    },
);

test(
    "blog author cannot remove an entry from someone else's collection",
    { skip },
    async () => {
        const { DELETE } = await import("../app/api/library/collections/[id]/entries/route.js");
        const { sqlite, context } = setup();
        try {
            const res = await withSession("u-author", () =>
                DELETE(req("/api/library/collections/c-1/entries?blogId=b-1"), { params: Promise.resolve({ id: "c-1" }) }),
            );
            assert.equal(res.status, 404);
            const body = await res.json();
            assert.equal(body.error, "Collection not found");
            assert.equal(
                sqlite.prepare("SELECT COUNT(*) AS n FROM curated_collection_entries WHERE collection_id = 'c-1' AND blog_id = 'b-1'").get().n,
                1,
            );
        } finally {
            context.restore();
        }
    },
);

test(
    "unrelated user cannot remove an entry from someone else's collection",
    { skip },
    async () => {
        const { DELETE } = await import("../app/api/library/collections/[id]/entries/route.js");
        const { sqlite, context } = setup();
        try {
            const res = await withSession("u-other", () =>
                DELETE(req("/api/library/collections/c-1/entries?blogId=b-1"), { params: Promise.resolve({ id: "c-1" }) }),
            );
            assert.equal(res.status, 404);
            assert.equal(
                sqlite.prepare("SELECT COUNT(*) AS n FROM curated_collection_entries WHERE collection_id = 'c-1' AND blog_id = 'b-1'").get().n,
                1,
            );
        } finally {
            context.restore();
        }
    },
);
