import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";
import { D1_MAX_BOUND_PARAMS } from "../lib/d1Batch.js";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { GET: commentsGET } = await import("../app/api/blogs/[slugid]/comments/route.js");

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
        ...stmt,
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
        db: {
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
        },
        maxBinds() {
            return bindCounts.length ? Math.max(...bindCounts) : 0;
        },
    };
}

function setup(t) {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const now = Math.floor(Date.now() / 1000);

    sqlite.exec("BEGIN");
    const insertUser = sqlite.prepare(
        "INSERT INTO users (id, email, username, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const insertNs = sqlite.prepare(
        "INSERT INTO namespaces (name, owner_type, owner_id, created_at) VALUES (?, 'user', ?, unixepoch())",
    );
    for (const [id, username] of [
        ["u-author", "authorperson"],
        ["u-commenter", "commenter"],
        ["u-mentioned", "mentioneduser"],
        ["u-mentioned2", "othermention"],
    ]) {
        insertUser.run(id, `${username}@example.com`, username, username, now, now);
        insertNs.run(username, id);
    }

    sqlite
        .prepare(
            `INSERT INTO blogs (id, slugid, slug, title, author_id, published_as, status, secret, allow_comments, created_at, updated_at, published_at)
     VALUES ('b-busy', 'busy-abc', 'busy-post', 'Busy Thread', 'u-author', 'personal', 'published', 0, 1, ?, ?, ?)`,
        )
        .run(now, now, now);
    sqlite.exec("COMMIT");

    const { db, maxBinds } = d1WithBoundParamLimit(sqlite);
    const context = useRequestContext({ DB: db, KV: memoryKV() });
    t.after(() => context.restore());
    return { sqlite, db, maxBinds };
}

function insertCommentTree(sqlite, topCount, repliesPerTop) {
    const now = Math.floor(Date.now() / 1000);
    const insertComment = sqlite.prepare(
        "INSERT INTO comments (id, blog_id, user_id, parent_id, content, created_at, updated_at) VALUES (?, 'b-busy', 'u-commenter', ?, ?, ?, ?)",
    );
    const insertMention = sqlite.prepare(
        "INSERT INTO comment_mentions (comment_id, user_id) VALUES (?, ?)",
    );
    const tops = [];
    const replies = [];
    sqlite.exec("BEGIN");
    for (let i = 0; i < topCount; i++) {
        const cid = `c-top-${i}`;
        tops.push(cid);
        insertComment.run(cid, null, `Top comment ${i} cc @mentioneduser`, now + i, now + i);
        for (let j = 0; j < repliesPerTop; j++) {
            const rid = `c-reply-${i}-${j}`;
            replies.push(rid);
            insertComment.run(rid, cid, `Reply ${i}.${j} cc @mentioneduser`, now + i + j / 1000, now);
        }
    }
    sqlite.exec("COMMIT");
    return { tops, replies, insertMention };
}

async function fetchComments(slugid, query = "") {
    return commentsGET(
        new Request(`https://blogs.elixpo.com/api/blogs/${slugid}/comments${query}`),
        { params: Promise.resolve({ slugid }) },
    );
}

test("comment mentions survive >100 comment+reply IDs on a default page", async (t) => {
    const { sqlite, maxBinds } = setup(t);
    const { insertMention } = insertCommentTree(sqlite, 20, 6);

    const mentionUser = sqlite.prepare("SELECT id FROM users WHERE username = ?").get("mentioneduser").id;
    const otherUser = sqlite.prepare("SELECT id FROM users WHERE username = ?").get("othermention").id;
    sqlite.exec("BEGIN");
    insertMention.run("c-top-0", mentionUser);
    insertMention.run("c-top-0", otherUser);
    insertMention.run("c-reply-3-2", mentionUser);
    insertMention.run("c-reply-19-5", mentionUser);
    insertMention.run("c-top-19", otherUser);
    sqlite.exec("COMMIT");

    const res = await fetchComments("b-busy");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.total, 20);
    assert.equal(body.comments.length, 20);

    const byId = new Map();
    for (const c of body.comments) {
        byId.set(c.id, c);
        assert.ok(Array.isArray(c.mentions), `comment ${c.id} mentions must be an array`);
        for (const r of c.replies) {
            byId.set(r.id, r);
            assert.ok(Array.isArray(r.mentions), `reply ${r.id} mentions must be an array`);
        }
    }

    assert.deepEqual(new Set(byId.get("c-top-0").mentions), new Set(["mentioneduser", "othermention"]));
    assert.deepEqual(byId.get("c-reply-3-2").mentions, ["mentioneduser"]);
    assert.deepEqual(byId.get("c-reply-19-5").mentions, ["mentioneduser"]);
    assert.deepEqual(byId.get("c-top-19").mentions, ["othermention"]);
    assert.deepEqual(byId.get("c-top-1").mentions, []);
    assert.ok(maxBinds() <= D1_MAX_BOUND_PARAMS, `max bound params was ${maxBinds()}`);
    assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
});

test("comment mentions survive a max-size page with thousands of reply IDs", async (t) => {
    const { sqlite, maxBinds } = setup(t);
    insertCommentTree(sqlite, 50, 100);
    const mentionUser = sqlite.prepare("SELECT id FROM users WHERE username = ?").get("mentioneduser").id;

    sqlite.exec("BEGIN");
    sqlite.prepare("INSERT INTO comment_mentions (comment_id, user_id) VALUES (?, ?)").run("c-top-0", mentionUser);
    sqlite.prepare("INSERT INTO comment_mentions (comment_id, user_id) VALUES (?, ?)").run("c-reply-25-50", mentionUser);
    sqlite.prepare("INSERT INTO comment_mentions (comment_id, user_id) VALUES (?, ?)").run("c-reply-49-99", mentionUser);
    sqlite.exec("COMMIT");

    const res = await fetchComments("b-busy", "?limit=50");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.comments.length, 50);

    let mentionedCount = 0;
    for (const c of body.comments) {
        if (c.mentions.includes("mentioneduser")) mentionedCount++;
        for (const r of c.replies) {
            assert.ok(Array.isArray(r.mentions));
            if (r.mentions.includes("mentioneduser")) mentionedCount++;
        }
    }
    assert.equal(mentionedCount, 3);
    assert.ok(maxBinds() <= D1_MAX_BOUND_PARAMS, `max bound params was ${maxBinds()}`);
});

test("comment mentions work right at the 99/100/101 D1 bind boundary", async (t) => {
    for (const [replyCount, totalIds] of [[79, 99], [80, 100], [81, 101]]) {
        const { sqlite, maxBinds } = setup(t);
        insertCommentTree(sqlite, 20, 0);
        const now = Math.floor(Date.now() / 1000);
        const mentionUser = sqlite.prepare("SELECT id FROM users WHERE username = ?").get("mentioneduser").id;
        sqlite.exec("BEGIN");
        for (let i = 0; i < replyCount; i++) {
            const rid = `c-breply-${i}`;
            sqlite.prepare(
                "INSERT INTO comments (id, blog_id, user_id, parent_id, content, created_at, updated_at) VALUES (?, 'b-busy', 'u-commenter', 'c-top-0', 'reply', ?, ?)",
            ).run(rid, now, now);
            sqlite.prepare("INSERT INTO comment_mentions (comment_id, user_id) VALUES (?, ?)").run(rid, mentionUser);
        }
        sqlite.exec("COMMIT");

        const res = await fetchComments("b-busy", "?limit=20");
        assert.equal(res.status, 200);
        const body = await res.json();
        const all = body.comments.flatMap((c) => [c, ...c.replies]);
        assert.equal(all.length, totalIds, `expected ${totalIds} comments+replies`);
        assert.ok(all.every((c) => Array.isArray(c.mentions)), `boundary ${totalIds}: mentions missing`);
        const top0 = body.comments.find((c) => c.id === "c-top-0");
        const mentionedReplies = top0.replies.filter((r) => r.mentions.includes("mentioneduser"));
        assert.equal(mentionedReplies.length, replyCount);
        assert.ok(maxBinds() <= D1_MAX_BOUND_PARAMS, `boundary ${totalIds}: max binds ${maxBinds()}`);
    }
});
