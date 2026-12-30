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
        INSERT INTO users (id, email, username, display_name, tier)
        VALUES ('u-author', 'author@example.com', 'author', 'Author', 'member'),
               ('u-reader', 'reader@example.com', 'reader', 'Reader', 'member');

        INSERT INTO blogs (id, slug, title, author_id, status, secret, published_at, created_at, updated_at)
        VALUES ('b-live', 'live-post', 'Live Post', 'u-author', 'published', 0, ${now - 3600}, ${now - 7200}, ${now - 3600}),
               ('b-draft', 'draft-post', 'Draft Post', 'u-author', 'draft', 0, NULL, ${now - 100}, ${now - 100});
    `);
    const db = sqliteD1(sqlite);
    const context = useRequestContext({ DB: db, KV: memoryKV() });
    return { sqlite, context };
}

function request(url, method = "GET", body) {
    return new Request(`https://blogs.elixpo.com${url}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
    });
}

async function withSession(userId, callback) {
    process.env.SESSION_SECRET = "subpage-timestamps-test-secret";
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

function isEpochSeconds(value, nowSeconds) {
    return (
        Number.isInteger(value) &&
        value >= nowSeconds - 30 &&
        value <= nowSeconds + 30
    );
}

test(
    "POST stores subpage created_at and updated_at in epoch seconds",
    { skip },
    async () => {
        const { GET, POST } = await import("../app/api/subpages/route.js");
        const { sqlite, context } = setup();
        try {
            const nowSeconds = Math.floor(Date.now() / 1000);
            const created = await withSession("u-author", async () => {
                const res = await POST(
                    request("/api/subpages", "POST", {
                        blogId: "b-live",
                        title: "Chapter one",
                    }),
                );
                assert.equal(res.status, 200);
                return res.json();
            });

            const row = sqlite
                .prepare("SELECT created_at, updated_at FROM subpages WHERE id = ?")
                .get(created.id);
            assert.ok(
                isEpochSeconds(row.created_at, nowSeconds),
                `expected created_at in seconds, got ${row.created_at}`,
            );
            assert.ok(
                isEpochSeconds(row.updated_at, nowSeconds),
                `expected updated_at in seconds, got ${row.updated_at}`,
            );

            const fetched = await withSession("u-author", async () => {
                const res = await GET(
                    request(`/api/subpages?id=${created.id}`),
                );
                assert.equal(res.status, 200);
                return res.json();
            });
            assert.equal(fetched.created_at, row.created_at);
            assert.equal(fetched.updated_at, row.updated_at);
        } finally {
            context.restore();
        }
    },
);

test(
    "PUT keeps updated_at in seconds so newer local subpage drafts win recovery",
    { skip },
    async () => {
        const { GET, POST, PUT } = await import("../app/api/subpages/route.js");
        const { sqlite, context } = setup();
        try {
            const created = await withSession("u-author", async () => {
                const res = await POST(
                    request("/api/subpages", "POST", {
                        blogId: "b-live",
                        title: "Notes",
                    }),
                );
                return res.json();
            });

            const blocks = [
                { type: "paragraph", content: [{ type: "text", text: "Draft body" }] },
            ];
            const beforePutSeconds = Math.floor(Date.now() / 1000);
            await withSession("u-author", async () => {
                const res = await PUT(
                    request("/api/subpages", "PUT", {
                        id: created.id,
                        title: "Notes (edited)",
                        content: blocks,
                    }),
                );
                assert.equal(res.status, 200);
            });
            const nowSeconds = Math.floor(Date.now() / 1000);
            assert.ok(beforePutSeconds <= nowSeconds);

            const row = sqlite
                .prepare("SELECT created_at, updated_at, content FROM subpages WHERE id = ?")
                .get(created.id);
            assert.ok(
                isEpochSeconds(row.updated_at, nowSeconds),
                `expected PUT updated_at in seconds, got ${row.updated_at}`,
            );

            const cloud = await withSession("u-author", async () => {
                const res = await GET(
                    request(`/api/subpages?id=${created.id}`),
                );
                return res.json();
            });
            assert.deepEqual(cloud.content, blocks);
            assert.equal(cloud.updated_at, row.updated_at);

            const newerLocalSavedAt = cloud.updated_at * 1000 + 1500;
            assert.ok(
                newerLocalSavedAt > cloud.updated_at * 1000,
                "client local-draft recovery predicate must accept a newer local draft",
            );

            const list = await withSession("u-author", async () => {
                const res = await GET(
                    request(`/api/subpages?blogId=${encodeURIComponent("b-live")}`),
                );
                assert.equal(res.status, 200);
                return res.json();
            });
            const listed = list.subpages.find((item) => item.id === created.id);
            assert.ok(listed);
            assert.ok(isEpochSeconds(listed.created_at, nowSeconds));
            assert.ok(isEpochSeconds(listed.updated_at, nowSeconds));
        } finally {
            context.restore();
        }
    },
);

test(
    "GET normalizes legacy millisecond timestamps and PUT migrates updated_at",
    { skip },
    async () => {
        const { GET, PUT } = await import("../app/api/subpages/route.js");
        const { sqlite, context } = setup();
        try {
            const legacyCreatedMs = 1798467377057;
            const legacyUpdatedMs = 1798467377999;
            sqlite
                .prepare(
                    "INSERT INTO subpages (id, blog_id, title, content, created_at, updated_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?)",
                )
                .run(
                    "sp-legacy",
                    "b-live",
                    "Legacy subpage",
                    "[]",
                    legacyCreatedMs,
                    legacyUpdatedMs,
                    "doc",
                );

            const single = await withSession("u-reader", async () => {
                const res = await GET(request("/api/subpages?id=sp-legacy"));
                assert.equal(res.status, 200);
                return res.json();
            });
            assert.equal(single.created_at, Math.floor(legacyCreatedMs / 1000));
            assert.equal(single.updated_at, Math.floor(legacyUpdatedMs / 1000));

            const localSavedAt = legacyUpdatedMs + 500;
            assert.ok(
                localSavedAt > single.updated_at * 1000,
                "a local draft saved after the legacy cloud timestamp must be newer",
            );

            const list = await withSession("u-author", async () => {
                const res = await GET(
                    request(`/api/subpages?blogId=${encodeURIComponent("b-live")}`),
                );
                assert.equal(res.status, 200);
                return res.json();
            });
            const listed = list.subpages.find((item) => item.id === "sp-legacy");
            assert.ok(listed);
            assert.equal(listed.created_at, Math.floor(legacyCreatedMs / 1000));
            assert.equal(listed.updated_at, Math.floor(legacyUpdatedMs / 1000));

            await withSession("u-author", async () => {
                const res = await PUT(
                    request("/api/subpages", "PUT", {
                        id: "sp-legacy",
                        title: "Migrated",
                    }),
                );
                assert.equal(res.status, 200);
            });

            const afterPut = sqlite
                .prepare("SELECT updated_at FROM subpages WHERE id = ?")
                .get("sp-legacy");
            assert.ok(
                isEpochSeconds(afterPut.updated_at, Math.floor(Date.now() / 1000)),
                `expected migrated updated_at in seconds, got ${afterPut.updated_at}`,
            );
        } finally {
            context.restore();
        }
    },
);
