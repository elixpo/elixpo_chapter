import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import test from "node:test";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { signSession } = await import("../lib/auth.js");
const { compressBlogContent } = await import("../lib/compress.js");
const { isModerationHeld, MODERATION_HOLD_STATUS, MODERATION_HOLD_MESSAGE } = await import("../lib/moderationHold.js");

let DatabaseSync;
try {
    ({ DatabaseSync } = await import("node:sqlite"));
} catch {}
const skip = !DatabaseSync && "node:sqlite is not available on this runtime";

const COOKIES = Symbol.for("lixblogs.test.cookies");
const NOW = 1_800_000_000;
const TOKEN = `lix_pat_moderation_hold_${"b".repeat(24)}`;

const GOOD_BODY = "Building a reliable publishing pipeline takes careful thought about queues retries and observability so every story goes live right on time.";

function blocks(text) {
    return [{ id: "p1", type: "paragraph", content: [{ type: "text", text }] }];
}

async function routes() {
    const [publish, unpublish, restore, manage] = await Promise.all([
        import("../app/api/v1/blogs/[id]/publish/route.js"),
        import("../app/api/v1/blogs/[id]/unpublish/route.js"),
        import("../app/api/v1/blogs/[id]/restore/route.js"),
        import("../app/api/blogs/[slugid]/manage/route.js"),
    ]);
    return {
        v1Publish: publish.POST,
        v1Unpublish: unpublish.POST,
        v1Restore: restore.POST,
        manage: manage.PATCH,
    };
}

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
    const content = compressBlogContent(blocks(GOOD_BODY));
    sqlite.exec(`
        INSERT INTO users (id, email, username, display_name, tier) VALUES
            ('u-author', 'author@example.com', 'author', 'Author', 'pro'),
            ('u-reader', 'reader@example.com', 'reader', 'Reader', 'free');

        INSERT INTO namespaces (name, owner_type, owner_id) VALUES ('author', 'user', 'u-author');
    `);
    sqlite.prepare(`
        INSERT INTO api_personal_access_tokens (id, user_id, name, token_prefix, token_hash, scopes, resource_type)
        VALUES ('pat-hold', 'u-author', 'Hold test', ?, ?, ?, 'personal')
    `).run(TOKEN.slice(0, 12), createHash("sha256").update(TOKEN).digest("hex"), JSON.stringify([
        "lixblogs:blog:read", "lixblogs:blog:write", "lixblogs:blog:publish", "lixblogs:blog:delete",
    ]));
    const insert = sqlite.prepare(`
        INSERT INTO blogs (id, slugid, slug, title, content, author_id, published_as, status, secret,
            read_time_minutes, created_at, updated_at, published_at, pre_delete_status, deleted_at,
            moderation_status, moderation_score, moderation_reason, moderation_evaluated_at)
        VALUES (?, ?, ?, ?, ?, 'u-author', 'personal', ?, 0, 3, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run("b-held", "b-held", "held-story", "Held Story", content, "under_review",
        NOW - 500, NOW - 500, NOW - 500, null, null, "Unsafe-Very-High", 1.5, "flagged", NOW - 400);
    insert.run("b-trash-held", "b-trash-held", "trashed-held", "Trashed Held", content, "trashed",
        NOW - 500, NOW - 100, NOW - 500, "under_review", NOW - 100, "Unsafe-Very-High", 1.5, "flagged", NOW - 400);
    insert.run("b-draft", "b-draft", "stale-verdict-draft", "Stale Verdict Draft", content, "draft",
        NOW - 500, NOW - 100, null, null, null, "Safe", 9.2, "old verdict", NOW - 200);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

function freezeClock(t, seconds = NOW) {
    return t.mock.method(Date, "now", () => seconds * 1000);
}

function withFetchStub(t) {
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, init = {}) => {
        calls.push({ url: String(url), method: init?.method || "GET" });
        return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
        });
    });
    process.env.ELIXPOO_GH_TOKEN = "test-gh-token";
    t.after(() => {
        delete process.env.ELIXPOO_GH_TOKEN;
    });
    return calls;
}

function patRequest(url, { method = "POST", body, idempotencyKey } = {}) {
    const headers = {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        "If-Match": "*",
    };
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    return new Request(`https://blogs.elixpo.com${url}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
}

function manageRequest(slugid, action) {
    return new Request(`https://blogs.elixpo.com/api/blogs/${slugid}/manage`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
    });
}

async function withSession(userId, callback) {
    process.env.SESSION_SECRET = "moderation-hold-test-secret";
    const cookie = await signSession({ userId, sessionExpiresAt: Date.now() + 3600_000 });
    const previousCookies = globalThis[COOKIES];
    globalThis[COOKIES] = new Map([["lixblogs_session", { value: cookie }]]);
    try {
        return await callback();
    } finally {
        if (previousCookies === undefined) delete globalThis[COOKIES];
        else globalThis[COOKIES] = previousCookies;
        delete process.env.SESSION_SECRET;
    }
}

const getBlog = (sqlite, id) => sqlite.prepare("SELECT * FROM blogs WHERE id = ?").get(id) || null;

test("isModerationHeld only matches the under_review hold status", () => {
    assert.equal(MODERATION_HOLD_STATUS, "under_review");
    assert.equal(isModerationHeld({ status: "under_review" }), true);
    for (const status of ["draft", "scheduled", "published", "unlisted", "archived", "trashed", null, undefined]) {
        assert.equal(isModerationHeld({ status }), false);
    }
    assert.equal(isModerationHeld(null), false);
    assert.match(MODERATION_HOLD_MESSAGE, /moderation review/);
});

test("API v1 publish and unpublish refuse to lift a moderation hold", { skip }, async (t) => {
    freezeClock(t);
    withFetchStub(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        const publish = await r.v1Publish(
            patRequest("/api/v1/blogs/b-held/publish", { body: { status: "published" }, idempotencyKey: "publish-held-1" }),
            { params: Promise.resolve({ id: "b-held" }) },
        );
        assert.equal(publish.status, 409);
        assert.equal((await publish.json()).error.code, "moderation_hold");
        assert.equal(getBlog(sqlite, "b-held").status, "under_review", "publish must not clear the hold");

        const unpublish = await r.v1Unpublish(
            patRequest("/api/v1/blogs/b-held/unpublish"),
            { params: Promise.resolve({ id: "b-held" }) },
        );
        assert.equal(unpublish.status, 409);
        assert.equal((await unpublish.json()).error.code, "moderation_hold");
        assert.equal(getBlog(sqlite, "b-held").status, "under_review", "unpublish must not reset a held post to draft");

        const idempotency = sqlite.prepare(
            "SELECT COUNT(*) AS c FROM api_idempotency_keys WHERE operation = 'blogs.publish' AND idempotency_key = 'publish-held-1'",
        ).get();
        assert.equal(idempotency.c, 0, "a refused request must not keep its idempotency reservation");
    } finally {
        context.restore();
    }
});

test("web manage unlist and archive cannot lift a moderation hold", { skip }, async (t) => {
    freezeClock(t);
    withFetchStub(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        await withSession("u-author", async () => {
            for (const action of ["unlist", "archive"]) {
                const res = await r.manage(manageRequest("b-held", action), { params: Promise.resolve({ slugid: "b-held" }) });
                assert.equal(res.status, 409, `${action} must be refused on a held post`);
                assert.match((await res.json()).error, /moderation review/);
                assert.equal(getBlog(sqlite, "b-held").status, "under_review");
            }
        });
    } finally {
        context.restore();
    }
});

test("restoring a trashed held post keeps it hidden and unpublishable", { skip }, async (t) => {
    freezeClock(t);
    withFetchStub(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        const restore = await r.v1Restore(
            patRequest("/api/v1/blogs/b-trash-held/restore"),
            { params: Promise.resolve({ id: "b-trash-held" }) },
        );
        assert.equal(restore.status, 200);
        const restored = await restore.json();
        assert.equal(restored.data.status, "under_review", "restore must return the hold, not a draft");
        const row = getBlog(sqlite, "b-trash-held");
        assert.equal(row.status, "under_review");
        assert.equal(row.deleted_at, null);
        assert.equal(row.pre_delete_status, null);

        const publish = await r.v1Publish(
            patRequest("/api/v1/blogs/b-trash-held/publish", { body: { status: "published" }, idempotencyKey: "publish-restored-held-1" }),
            { params: Promise.resolve({ id: "b-trash-held" }) },
        );
        assert.equal(publish.status, 409);
        assert.equal((await publish.json()).error.code, "moderation_hold");
        assert.equal(getBlog(sqlite, "b-trash-held").status, "under_review");
    } finally {
        context.restore();
    }
});

test("publishing a draft through API v1 queues moderation and clears stale verdicts", { skip }, async (t) => {
    freezeClock(t);
    const calls = withFetchStub(t);
    const r = await routes();
    const { sqlite, context } = setup();
    try {
        const res = await r.v1Publish(
            patRequest("/api/v1/blogs/b-draft/publish", { body: { status: "published" }, idempotencyKey: "publish-draft-1" }),
            { params: Promise.resolve({ id: "b-draft" }) },
        );
        assert.equal(res.status, 200);
        const row = getBlog(sqlite, "b-draft");
        assert.equal(row.status, "published");
        assert.equal(row.moderation_status, "Pending", "API publish must enter the moderation queue");
        assert.equal(row.moderation_score, null);
        assert.equal(row.moderation_reason, null);
        assert.equal(row.moderation_evaluated_at, null);
        await context.settle();
        assert.ok(calls.some((call) => call.url.endsWith("/dispatches")), "publish must dispatch the moderation workflow");
    } finally {
        context.restore();
    }
});
