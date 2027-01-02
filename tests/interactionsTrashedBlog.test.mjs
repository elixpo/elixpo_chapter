import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import test from "node:test";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

let DatabaseSync;
try {
    ({ DatabaseSync } = await import("node:sqlite"));
} catch {}
const skip = !DatabaseSync && "node:sqlite is not available on this runtime";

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
            ('u-owner', 'owner@example.com', 'owner', 'Owner');
        INSERT INTO blogs (id, slug, slugid, title, subtitle, content, excerpt, author_id, published_as, status, published_at, updated_at, created_at, deleted_at, like_count, clap_total, comment_count, view_count)
        VALUES
            ('b-trashed', 'trashed-post', 's-trashed', 'Trashed Post', 'sub', '[]', 'excerpt', 'u-owner', 'personal', 'trashed', ${now - 100}, ${now - 100}, ${now - 100}, ${now - 10}, 7, 9, 3, 100),
            ('b-live', 'live-post', 's-live', 'Live Post', 'sub', '[]', 'excerpt', 'u-owner', 'personal', 'published', ${now - 100}, ${now - 100}, ${now - 100}, NULL, 2, 4, 1, 55);
    `);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

test("interactions endpoint returns 404 for a trashed blog", { skip }, async () => {
    const { sqlite, context } = setup();
    try {
        const { GET } = await import("../app/api/blogs/[slugid]/interactions/route.js");
        const req = new Request("https://blogs.elixpo.com/api/blogs/b-trashed/interactions");
        const res = await GET(req, { params: Promise.resolve({ slugid: "b-trashed" }) });
        const body = await res.json().catch(() => ({}));
        assert.equal(res.status, 404, JSON.stringify(body));
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("interactions endpoint returns counts for a live public blog", { skip }, async () => {
    const { sqlite, context } = setup();
    try {
        const { GET } = await import("../app/api/blogs/[slugid]/interactions/route.js");
        const req = new Request("https://blogs.elixpo.com/api/blogs/b-live/interactions");
        const res = await GET(req, { params: Promise.resolve({ slugid: "b-live" }) });
        const body = await res.json().catch(() => ({}));
        assert.equal(res.status, 200, JSON.stringify(body));
        assert.equal(body.likeCount, 2);
        assert.equal(body.totalClaps, 4);
        assert.equal(body.commentCount, 1);
        assert.equal(body.viewCount, 55);
        assert.equal(body.liked, false);
        assert.equal(body.userClaps, 0);
        assert.equal(body.bookmarked, false);
    } finally {
        context.restore();
        sqlite.close();
    }
});
