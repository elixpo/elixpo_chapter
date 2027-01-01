import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { D1_MAX_BOUND_PARAMS } from "../lib/d1Batch.js";
import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { GET: searchBlogsGET } = await import("../app/api/search/blogs/route.js");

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
    const now = Math.floor(Date.now() / 1000);
    const titleWords = Array.from({ length: 30 }, (_, i) => `word${i}`);
    const title = titleWords.join(" ");
    sqlite
        .prepare(
            `INSERT INTO users (id, email, username, display_name)
             VALUES ('u-alice', 'alice@example.com', 'alice', 'Alice')`,
        )
        .run();
    sqlite
        .prepare(
            `INSERT INTO orgs (id, slug, name, owner_id, visibility)
             VALUES ('org-acme', 'acme', 'Acme', 'u-alice', 'public')`,
        )
        .run();
    sqlite
        .prepare(
            `INSERT INTO blogs (id, slug, title, author_id, published_as, status, created_at, updated_at, published_at)
             VALUES ('b-long', 'long-search-post', ?, 'u-alice', 'org:org-acme', 'published', ?, ?, ?)`,
        )
        .run(title, now, now, now);
    sqlite
        .prepare("INSERT INTO blog_tags (blog_id, tag) VALUES ('b-long', 'release')")
        .run();
    const db = d1WithBoundParamLimit(sqlite);
    const context = useRequestContext({ DB: db, KV: memoryKV() });
    t.after(() => context.restore());
    return { db, titleWords };
}

function searchUrl(q) {
    const url = new URL("https://blogs.elixpo.com/api/search/blogs");
    url.searchParams.set("q", q);
    url.searchParams.set("fields", "slugid,slug,title");
    return new Request(url.toString(), { method: "GET" });
}

test("long free-text queries stay within the D1 bind limit and still return the matching post", async (t) => {
    const { db, titleWords } = setup(t);
    const res = await searchBlogsGET(searchUrl(titleWords.join(" ")));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.blogs.map((b) => b.slugid), ["b-long"]);
    assert.ok(db.maxBinds() <= D1_MAX_BOUND_PARAMS, `max binds ${db.maxBinds()}`);
});

test("long qualifier lists stay within the D1 bind limit and keep search behavior", async (t) => {
    const { db } = setup(t);
    const cases = [
        [Array.from({ length: 120 }, () => "tag:release").join(" "), ["b-long"]],
        [Array.from({ length: 120 }, () => "author:alice").join(" "), ["b-long"]],
        [Array.from({ length: 120 }, () => "org:acme").join(" "), ["b-long"]],
        [Array.from({ length: 120 }, () => "-is:published").join(" "), []],
        [Array.from({ length: 120 }, () => "created:2025-01-01").join(" "), []],
    ];
    for (const [q, expected] of cases) {
        const res = await searchBlogsGET(searchUrl(q));
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.deepEqual(body.blogs.map((b) => b.slugid), expected, `unexpected results for ${q.slice(0, 40)}`);
        assert.ok(db.maxBinds() <= D1_MAX_BOUND_PARAMS, `max binds ${db.maxBinds()}`);
    }
});
