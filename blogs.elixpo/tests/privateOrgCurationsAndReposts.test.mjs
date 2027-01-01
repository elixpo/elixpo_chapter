import assert from "node:assert/strict";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import path from "node:path";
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
    INSERT INTO users (id, email, username, display_name)
    VALUES ('u-alice', 'alice@example.com', 'alice', 'Alice'),
           ('u-bob', 'bob@example.com', 'bob', 'Bob'),
           ('u-carol', 'carol@example.com', 'carol', 'Carol');

    INSERT INTO orgs (id, slug, name, owner_id, visibility)
    VALUES ('org-priv', 'secret-team', 'Secret Team', 'u-alice', 'private'),
           ('org-pub', 'acme', 'Acme', 'u-alice', 'public');

    INSERT INTO org_members (org_id, user_id, role)
    VALUES ('org-priv', 'u-carol', 'write');

    INSERT INTO blogs
      (id, slug, slugid, title, author_id, published_as, status, published_at, secret, deleted_at)
    VALUES
      ('b-priv', 'private-post', 'b-priv', 'Private Post', 'u-alice', 'org:org-priv', 'published', ${now - 600}, 0, NULL),
      ('b-pub', 'public-post', 'b-pub', 'Public Post', 'u-alice', 'org:org-pub', 'published', ${now - 500}, 0, NULL),
      ('b-personal', 'personal-post', 'b-personal', 'Personal Post', 'u-alice', 'personal', 'published', ${now - 400}, 0, NULL);

    INSERT INTO bookmark_collections (id, user_id, name, slug, visibility)
    VALUES ('col-bob', 'u-bob', 'Bob Reads', 'bob-reads', 'public'),
           ('col-carol', 'u-carol', 'Carol Reads', 'carol-reads', 'public');
  `);
    const db = sqliteD1(sqlite);
    const context = useRequestContext({ DB: db, KV: memoryKV() });
    return { sqlite, db, context };
}

function request(url, method = "GET", body) {
    return new Request(`https://blogs.elixpo.com${url}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
    });
}

async function withSession(userId, callback) {
    process.env.SESSION_SECRET = "private-org-interactions-test-secret";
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
    "outsiders cannot repost a private-org story, org members can",
    { skip },
    async () => {
        const { POST, GET } = await import(
            "../app/api/blogs/[slugid]/repost/route.js"
        );
        const { sqlite, context } = setup();
        try {
            await withSession("u-bob", async () => {
                const blocked = await POST(request("/api/blogs/b-priv/repost", "POST"), {
                    params: { slugid: "b-priv" },
                });
                assert.equal(blocked.status, 404);
                const info = await GET(request("/api/blogs/b-priv/repost"), {
                    params: { slugid: "b-priv" },
                });
                assert.deepEqual(await info.json(), { count: 0, reposted: false });
            });

            assert.equal(
                sqlite
                    .prepare("SELECT COUNT(*) c FROM reposts WHERE blog_id = 'b-priv'")
                    .get().c,
                0,
                "no repost row may be created by an outsider",
            );

            await withSession("u-carol", async () => {
                const allowed = await POST(request("/api/blogs/b-priv/repost", "POST"), {
                    params: { slugid: "b-priv" },
                });
                assert.equal(allowed.status, 200);
                assert.equal((await allowed.json()).reposted, true);
            });

            await withSession("u-bob", async () => {
                const publicPost = await POST(request("/api/blogs/b-pub/repost", "POST"), {
                    params: { slugid: "b-pub" },
                });
                assert.equal(publicPost.status, 200);
            });
        } finally {
            context.restore();
        }
    },
);

test(
    "reshared listing hides reposted private-org stories from outsiders",
    { skip },
    async () => {
        const { GET } = await import("../app/api/blogs/list/route.js");
        const { sqlite, context } = setup();
        try {
            sqlite.exec(
                "INSERT INTO reposts (user_id, blog_id) VALUES ('u-bob', 'b-priv'), ('u-bob', 'b-pub')",
            );
            await withSession("u-bob", async () => {
                const response = await GET(request("/api/blogs/list?filter=reshared"));
                assert.equal(response.status, 200);
                const ids = (await response.json()).blogs.map((b) => b.id);
                assert.deepEqual(ids, ["b-pub"]);
            });
        } finally {
            context.restore();
        }
    },
);

test(
    "outsiders cannot add a private-org story to their curated collection",
    { skip },
    async () => {
        const { POST } = await import(
            "../app/api/library/collections/[id]/entries/route.js"
        );
        const { sqlite, context } = setup();
        try {
            await withSession("u-bob", async () => {
                const blocked = await POST(
                    request("/api/library/collections/col-bob/entries", "POST", {
                        blogId: "b-priv",
                    }),
                    { params: { id: "col-bob" } },
                );
                assert.equal(blocked.status, 404);
                assert.equal(
                    (await blocked.json()).error,
                    "Only accessible public blogs can be added",
                );

                const publicPost = await POST(
                    request("/api/library/collections/col-bob/entries", "POST", {
                        blogId: "b-pub",
                    }),
                    { params: { id: "col-bob" } },
                );
                assert.equal(publicPost.status, 201);
            });

            assert.equal(
                sqlite
                    .prepare(
                        "SELECT COUNT(*) c FROM curated_collection_entries WHERE collection_id = 'col-bob' AND blog_id = 'b-priv'",
                    )
                    .get().c,
                0,
                "no curated entry may be created for a private-org story by an outsider",
            );

            await withSession("u-carol", async () => {
                const member = await POST(
                    request("/api/library/collections/col-carol/entries", "POST", {
                        blogId: "b-priv",
                    }),
                    { params: { id: "col-carol" } },
                );
                assert.equal(member.status, 201);
            });
        } finally {
            context.restore();
        }
    },
);

test("API v1 collection entries apply the same private-org guard", async () => {
    const text = await readFile(
        new URL(
            "../app/api/v1/collections/[id]/entries/route.js",
            import.meta.url,
        ),
        "utf8",
    );
    assert.match(
        text,
        /LOWER\(COALESCE\(o\.visibility, 'public'\)\) != 'private'[\s\S]*OR o\.owner_id = \?[\s\S]*OR EXISTS \(SELECT 1 FROM org_members m WHERE m\.org_id = o\.id AND m\.user_id = \?\)/,
    );
});
