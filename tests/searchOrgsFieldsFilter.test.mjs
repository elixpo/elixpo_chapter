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
    VALUES ('u-alice', 'alice@example.com', 'alice', 'Alice');

    INSERT INTO orgs (id, slug, name, owner_id, visibility, bio, website)
    VALUES ('org-acme', 'acme', 'Acme', 'u-alice', 'public', 'secret bio', 'https://example.com');

    INSERT INTO org_members (org_id, user_id, role)
    VALUES ('org-acme', 'u-alice', 'owner');

    INSERT INTO blogs
      (id, slug, slugid, title, author_id, published_as, status, published_at, secret, deleted_at)
    VALUES
      ('b-1', 'org-post', 'b-1', 'Org Post', 'u-alice', 'org:org-acme', 'published', ${now - 600}, 0, NULL);

    INSERT INTO collections (id, org_id, slug, name, created_by, created_at, updated_at)
    VALUES ('c-1', 'org-acme', 'org-collection', 'Org Collection', 'u-alice', ${now - 500}, ${now - 500});
  `);
    const db = sqliteD1(sqlite);
    const context = useRequestContext({ DB: db, KV: memoryKV() });
    return { sqlite, context };
}

test(
    "org search returns only requested fields",
    { skip },
    async () => {
        const { GET } = await import("../app/api/search/orgs/route.js");
        const { context } = setup();
        try {
            const response = await GET(
                new Request(
                    "https://blogs.elixpo.com/api/search/orgs?q=acme&fields=slug,name,members,blogs,collections",
                ),
            );
            assert.equal(response.status, 200);
            const { orgs } = await response.json();
            assert.equal(orgs.length, 1);
            const org = orgs[0];
            assert.equal(org.id, "org-acme");
            assert.equal(org.slug, "acme");
            assert.equal(org.name, "Acme");
            assert.equal(org.member_count, 1);
            assert.equal(org.blog_count, 1);
            assert.equal(org.collection_count, 1);
            for (const key of [
                "owner_id",
                "bio",
                "website",
                "visibility",
                "description",
                "tagline",
                "logo_url",
                "created_at",
            ]) {
                assert.equal(
                    key in org,
                    false,
                    `${key} must not be returned when not requested`,
                );
            }
        } finally {
            context.restore();
        }
    },
);
