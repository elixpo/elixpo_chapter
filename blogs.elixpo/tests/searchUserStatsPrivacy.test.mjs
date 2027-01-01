import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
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
           ('u-bob', 'bob@example.com', 'bob', 'Bob');

    INSERT INTO orgs (id, slug, name, owner_id, visibility)
    VALUES ('org-priv', 'secret-team', 'Secret Team', 'u-alice', 'private'),
           ('org-pub', 'acme', 'Acme', 'u-alice', 'public');

    INSERT INTO blogs
      (id, slug, slugid, title, author_id, published_as, status, published_at, secret, deleted_at)
    VALUES
      ('b-priv', 'private-post', 'b-priv', 'Private Post', 'u-alice', 'org:org-priv', 'published', ${now - 600}, 0, NULL),
      ('b-pub', 'public-post', 'b-pub', 'Public Post', 'u-alice', 'org:org-pub', 'published', ${now - 500}, 0, NULL),
      ('b-personal', 'personal-post', 'b-personal', 'Personal Post', 'u-alice', 'personal', 'published', ${now - 400}, 0, NULL),
      ('b-draft', 'draft-post', 'b-draft', 'Draft Post', 'u-alice', 'personal', 'draft', NULL, 0, NULL),
      ('b-trashed', 'trashed-post', 'b-trashed', 'Trashed Post', 'u-alice', 'personal', 'published', ${now - 300}, 0, ${now - 100});

    INSERT INTO likes (blog_id, user_id)
    VALUES ('b-priv', 'u-bob'),
           ('b-pub', 'u-bob'),
           ('b-personal', 'u-bob'),
           ('b-draft', 'u-bob'),
           ('b-trashed', 'u-bob');
  `);
    const db = sqliteD1(sqlite);
    const context = useRequestContext({ DB: db, KV: memoryKV() });
    return { sqlite, context };
}

test(
    "user search counts only public published blogs and their likes",
    { skip },
    async () => {
        const { GET } = await import("../app/api/search/users/route.js");
        const { context } = setup();
        try {
            const response = await GET(
                new Request(
                    "https://blogs.elixpo.com/api/search/users?q=alice&fields=id,username,blogs,likes",
                ),
            );
            assert.equal(response.status, 200);
            const { users } = await response.json();
            assert.equal(users.length, 1);
            assert.equal(users[0].username, "alice");
            assert.equal(
                users[0].blog_count,
                2,
                "private-org, draft and trashed posts must not count",
            );
            assert.equal(
                users[0].total_likes,
                2,
                "likes on private-org, draft and trashed posts must not count",
            );
        } finally {
            context.restore();
        }
    },
);
