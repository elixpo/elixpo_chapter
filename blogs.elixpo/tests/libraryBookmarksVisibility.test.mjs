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
            ('u-viewer', 'viewer@example.com', 'viewer', 'Viewer'),
            ('u-member', 'member@example.com', 'member', 'Member');
        INSERT INTO orgs (id, name, slug, owner_id, visibility, created_at, updated_at) VALUES
            ('org-private', 'Private Org', 'private-org', 'u-owner', 'private', ${now}, ${now});
        INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES ('org-private', 'u-member', 'read', ${now});
        INSERT INTO blogs (id, slug, slugid, title, subtitle, content, excerpt, author_id, published_as, status, published_at, updated_at, created_at, deleted_at, secret)
        VALUES
            ('b-private', 'private-post', 's1', 'Private Org Post', 'secret subtitle', '[]', 'excerpt', 'u-owner', 'org:org-private', 'published', ${now}, ${now}, ${now}, NULL, 0),
            ('b-public', 'public-post', 's2', 'Public Post', 'public subtitle', '[]', 'excerpt', 'u-owner', 'personal', 'published', ${now}, ${now}, ${now}, NULL, 0);
        INSERT INTO bookmarks (user_id, blog_id, collection_id, created_at) VALUES
            ('u-viewer', 'b-private', NULL, ${now}),
            ('u-viewer', 'b-public', NULL, ${now - 1}),
            ('u-member', 'b-private', NULL, ${now});
    `);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

async function asUser(userId, fn) {
    process.env.SESSION_SECRET = "bookmark-visibility-test-secret";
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

test("bookmarks list hides private-org posts from non-members", { skip }, async () => {
    const { sqlite, context } = setup();
    try {
        const { GET } = await import("../app/api/library/bookmarks/route.js");
        const req = new Request("https://blogs.elixpo.com/api/library/bookmarks");
        const res = await asUser("u-viewer", () => GET(req));
        const body = await res.json().catch(() => ({}));
        assert.equal(res.status, 200, JSON.stringify(body));
        assert.deepEqual((body.bookmarks || []).map((b) => b.blog_id), ["b-public"]);
    } finally {
        context.restore();
        sqlite.close();
    }
});

test("bookmarks list includes private-org posts for org members", { skip }, async () => {
    const { sqlite, context } = setup();
    try {
        const { GET } = await import("../app/api/library/bookmarks/route.js");
        const req = new Request("https://blogs.elixpo.com/api/library/bookmarks");
        const res = await asUser("u-member", () => GET(req));
        const body = await res.json().catch(() => ({}));
        assert.equal(res.status, 200, JSON.stringify(body));
        assert.deepEqual((body.bookmarks || []).map((b) => b.blog_id), ["b-private"]);
    } finally {
        context.restore();
        sqlite.close();
    }
});
