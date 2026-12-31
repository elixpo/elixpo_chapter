import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";
import { D1_MAX_BOUND_PARAMS } from "../lib/d1Batch.js";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { hmacHex } = await import("../lib/hmac.js");
const { purgeUser } = await import("../lib/purgeUser.js");
const { POST: accountRevokedPOST } = await import(
    "../app/api/webhooks/account-revoked/route.js"
);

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

// Executes real SQL against node:sqlite while enforcing Cloudflare D1's hard
// ceiling of 100 bound parameters per statement (which local SQLite ignores).
function d1WithBoundParamLimit(sqlite) {
    const raw = sqliteD1(sqlite);
    const bindCounts = [];
    const check = (params) => {
        bindCounts.push(params.length);
        if (params.length > D1_MAX_BOUND_PARAMS) {
            throw new Error(`D1_ERROR: too many SQL variables (${params.length})`);
        }
    };
    const wrap = (stmt) => ({
        sql: stmt.sql,
        params: stmt.params,
        bind(...args) {
            return wrap(stmt.bind(...args));
        },
        all() {
            check(stmt.params);
            return stmt.all();
        },
        first() {
            check(stmt.params);
            return stmt.first();
        },
        run() {
            check(stmt.params);
            return stmt.run();
        },
    });
    return {
        bindCounts,
        maxBinds() {
            return bindCounts.length ? Math.max(...bindCounts) : 0;
        },
        prepare(sql) {
            return wrap(raw.prepare(sql));
        },
        async batch(statements) {
            const results = [];
            for (const item of statements) {
                check(item.params);
                results.push(await item.run());
            }
            return results;
        },
    };
}

function setup(t) {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const db = d1WithBoundParamLimit(sqlite);
    const context = useRequestContext({ DB: db, KV: memoryKV() });
    t.after(() => context.restore());
    return { sqlite, db };
}

function insertUser(sqlite, id, username) {
    sqlite
        .prepare(
            `INSERT INTO users (id, email, username, display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, unixepoch(), unixepoch())`,
        )
        .run(id, `${username}@example.com`, username, username);
    sqlite
        .prepare(
            "INSERT INTO namespaces (name, owner_type, owner_id, created_at) VALUES (?, 'user', ?, unixepoch())",
        )
        .run(username, id);
}

function insertBlog(sqlite, id, authorId, publishedAs, title = id) {
    const now = Math.floor(Date.now() / 1000);
    sqlite
        .prepare(
            `INSERT INTO blogs (id, slug, title, author_id, published_as, status, created_at, updated_at, published_at)
     VALUES (?, ?, ?, ?, ?, 'published', ?, ?, ?)`,
        )
        .run(id, `${id}-slug`, title, authorId, publishedAs, now, now, now);
}

function insertMedia(sqlite, id, userId, blogId) {
    sqlite
        .prepare(
            `INSERT INTO media_uploads (id, user_id, blog_id, cloudinary_public_id, size_bytes)
     VALUES (?, ?, ?, ?, 100)`,
        )
        .run(id, userId, blogId, `uploads/${id}`);
}

function count(sqlite, table, where = "", ...binds) {
    const sql = `SELECT COUNT(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ""}`;
    return sqlite.prepare(sql).get(...binds).n;
}

async function signedWebhookRequest(secret, event, userId) {
    const raw = JSON.stringify({ user_id: userId });
    return new Request("https://blogs.elixpo.com/api/webhooks/account-revoked", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-webhook-event": event,
            "x-webhook-timestamp": new Date().toISOString(),
            "x-webhook-signature": await hmacHex(raw, secret),
        },
        body: raw,
    });
}

test("webhook purges an author with >100 personal blogs within D1's bound-parameter limit", async (t) => {
    const secret = "test-accounts-webhook-secret";
    const prevSecret = process.env.ACCOUNTS_WEBHOOK_SECRET;
    const prevCloudName = process.env.CLOUDINARY_CLOUD_NAME;
    process.env.ACCOUNTS_WEBHOOK_SECRET = secret;
    delete process.env.CLOUDINARY_CLOUD_NAME;
    t.after(() => {
        if (prevSecret === undefined) delete process.env.ACCOUNTS_WEBHOOK_SECRET;
        else process.env.ACCOUNTS_WEBHOOK_SECRET = prevSecret;
        if (prevCloudName !== undefined) process.env.CLOUDINARY_CLOUD_NAME = prevCloudName;
    });

    const { sqlite, db } = setup(t);
    insertUser(sqlite, "u-prolific", "prolific");
    insertUser(sqlite, "u-reader", "reader");

    for (let i = 0; i < 125; i++) {
        const id = `b-victim-${i}`;
        insertBlog(sqlite, id, "u-prolific", "personal");
        sqlite.prepare("INSERT INTO blog_tags (blog_id, tag) VALUES (?, 'tech')").run(id);
        insertMedia(sqlite, `m-own-${i}`, "u-prolific", id);
        insertMedia(sqlite, `m-reader-${i}`, "u-reader", id);
        sqlite
            .prepare("INSERT INTO comments (id, blog_id, user_id, content, created_at, updated_at) VALUES (?, ?, 'u-reader', 'nice', unixepoch(), unixepoch())")
            .run(`c-${i}`, id);
        sqlite.prepare("INSERT INTO likes (blog_id, user_id, created_at) VALUES (?, 'u-reader', unixepoch())").run(id);
    }

    insertBlog(sqlite, "b-reader", "u-reader", "personal");
    insertMedia(sqlite, "m-reader-own", "u-reader", "b-reader");

    const res = await accountRevokedPOST(await signedWebhookRequest(secret, "app.revoked", "u-prolific"));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.found, true);
    assert.equal(body.blogsDeleted, 125);

    assert.equal(count(sqlite, "users", "id = ?", "u-prolific"), 0);
    assert.equal(count(sqlite, "namespaces", "name = ?", "prolific"), 0);
    assert.equal(count(sqlite, "blogs", "author_id = ?", "u-prolific"), 0);
    assert.equal(count(sqlite, "blog_tags"), 0);
    assert.equal(count(sqlite, "comments"), 0);
    assert.equal(count(sqlite, "likes"), 0);
    assert.equal(count(sqlite, "media_uploads", "blog_id LIKE ?", "b-victim-%"), 0);

    assert.equal(count(sqlite, "users", "id = ?", "u-reader"), 1);
    assert.equal(count(sqlite, "namespaces", "name = ?", "reader"), 1);
    assert.equal(count(sqlite, "blogs", "id = ?", "b-reader"), 1);
    assert.equal(count(sqlite, "media_uploads", "id = ?", "m-reader-own"), 1);
    assert.ok(db.maxBinds() <= D1_MAX_BOUND_PARAMS, `max bound params was ${db.maxBinds()}`);
    assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
});

test("webhook purges a 5-post solo org followed by a 130-post solo org without partial failure", async (t) => {
    const secret = "test-accounts-webhook-secret";
    const prevSecret = process.env.ACCOUNTS_WEBHOOK_SECRET;
    const prevCloudName = process.env.CLOUDINARY_CLOUD_NAME;
    process.env.ACCOUNTS_WEBHOOK_SECRET = secret;
    delete process.env.CLOUDINARY_CLOUD_NAME;
    t.after(() => {
        if (prevSecret === undefined) delete process.env.ACCOUNTS_WEBHOOK_SECRET;
        else process.env.ACCOUNTS_WEBHOOK_SECRET = prevSecret;
        if (prevCloudName !== undefined) process.env.CLOUDINARY_CLOUD_NAME = prevCloudName;
    });

    const { sqlite } = setup(t);
    insertUser(sqlite, "u-owner", "ownerperson");
    insertUser(sqlite, "u-keep", "keeperperson");
    const now = Math.floor(Date.now() / 1000);

    for (const [orgId, slug] of [["org-small", "smallorg"], ["org-big", "bigorg"]]) {
        sqlite
            .prepare("INSERT INTO orgs (id, slug, name, owner_id, created_at, updated_at) VALUES (?, ?, ?, 'u-owner', ?, ?)")
            .run(orgId, slug, slug, now, now);
        sqlite
            .prepare("INSERT INTO namespaces (name, owner_type, owner_id, created_at) VALUES (?, 'org', ?, unixepoch())")
            .run(slug, orgId);
        sqlite
            .prepare("INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, 'u-owner', 'admin', ?)")
            .run(orgId, now);
    }

    for (let i = 0; i < 5; i++) {
        insertBlog(sqlite, `b-small-${i}`, "u-owner", "org:org-small");
        insertMedia(sqlite, `m-small-${i}`, "u-owner", `b-small-${i}`);
    }
    for (let i = 0; i < 130; i++) {
        insertBlog(sqlite, `b-big-${i}`, "u-owner", "org:org-big");
        insertMedia(sqlite, `m-big-${i}`, "u-owner", `b-big-${i}`);
    }

    insertBlog(sqlite, "b-keep", "u-keep", "personal");

    const first = await accountRevokedPOST(await signedWebhookRequest(secret, "user.deleted", "u-owner"));
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.equal(body.ok, true);
    assert.equal(body.orgsDeleted, 2);

    assert.equal(count(sqlite, "users", "id = ?", "u-owner"), 0);
    assert.equal(count(sqlite, "orgs", "owner_id = ?", "u-owner"), 0);
    assert.equal(count(sqlite, "blogs", "author_id = ?", "u-owner"), 0);
    assert.equal(count(sqlite, "media_uploads"), 0);
    assert.equal(count(sqlite, "namespaces", "name IN ('ownerperson', 'smallorg', 'bigorg')"), 0);

    assert.equal(count(sqlite, "users", "id = ?", "u-keep"), 1);
    assert.equal(count(sqlite, "blogs", "id = ?", "b-keep"), 1);

    const second = await accountRevokedPOST(await signedWebhookRequest(secret, "user.deleted", "u-owner"));
    assert.equal(second.status, 200);
    assert.equal((await second.json()).found, false);
});

test("purgeUser chunks media lookups exactly at the D1 boundary (99, 100, 101 blogs)", async (t) => {
    for (const n of [99, 100, 101]) {
        const { sqlite, db } = setup(t);
        insertUser(sqlite, `u-${n}`, `user${n}`);
        for (let i = 0; i < n; i++) {
            const blogId = `b-${n}-${i}`;
            insertBlog(sqlite, blogId, `u-${n}`, "personal");
            insertMedia(sqlite, `m-${n}-${i}`, `u-${n}`, blogId);
        }
        const summary = await purgeUser(db, `u-${n}`, { deleteMedia: false });
        assert.equal(summary.blogsDeleted, n);
        assert.equal(count(sqlite, "users", "id = ?", `u-${n}`), 0);
        assert.equal(count(sqlite, "blogs"), 0);
        assert.equal(count(sqlite, "media_uploads"), 0);
        assert.ok(db.maxBinds() <= D1_MAX_BOUND_PARAMS, `n=${n}: max binds ${db.maxBinds()}`);
        assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
    }
});
