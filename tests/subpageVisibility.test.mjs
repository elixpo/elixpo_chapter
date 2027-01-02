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
        INSERT INTO users (id, email, username, display_name, tier) VALUES
          ('u-author', 'author@example.com', 'author', 'Author', 'member'),
          ('u-free', 'free@example.com', 'free', 'Free', 'free'),
          ('u-member', 'member@example.com', 'member', 'Member', 'member'),
          ('u-org-member', 'orgmember@example.com', 'orgmember', 'Org Member', 'free');

        INSERT INTO orgs (id, slug, name, owner_id, visibility) VALUES
          ('org-priv', 'secret-team', 'Secret Team', 'u-author', 'private');

        INSERT INTO org_members (org_id, user_id, role) VALUES
          ('org-priv', 'u-org-member', 'read');

        INSERT INTO blogs
          (id, slug, title, author_id, published_as, status, member_only, secret, published_at, deleted_at)
        VALUES
          ('b-open', 'open-post', 'Open Post', 'u-author', 'personal', 'published', 0, 0, ${now - 3600}, NULL),
          ('b-paid', 'paid-post', 'Paid Post', 'u-author', 'personal', 'published', 1, 0, ${now - 3600}, NULL),
          ('b-priv', 'priv-post', 'Private Org Post', 'u-author', 'org:org-priv', 'published', 0, 0, ${now - 3600}, NULL),
          ('b-paid-priv', 'paid-priv-post', 'Paid Private Org Post', 'u-author', 'org:org-priv', 'published', 1, 0, ${now - 3600}, NULL),
          ('b-secret', 'secret-post', 'Secret Post', 'u-author', 'personal', 'published', 0, 1, ${now - 3600}, NULL),
          ('b-draft', 'draft-post', 'Draft Post', 'u-author', 'personal', 'draft', 0, 0, NULL, NULL);

        INSERT INTO subpages (id, blog_id, title, content, created_at, updated_at, kind) VALUES
          ('sp-open', 'b-open', 'Open subpage', '[]', ${now - 100}, ${now - 100}, 'doc'),
          ('sp-paid', 'b-paid', 'Paid subpage', '[]', ${now - 100}, ${now - 100}, 'doc'),
          ('sp-priv', 'b-priv', 'Private org subpage', '[]', ${now - 100}, ${now - 100}, 'doc'),
          ('sp-paid-priv', 'b-paid-priv', 'Paid private org subpage', '[]', ${now - 100}, ${now - 100}, 'doc'),
          ('sp-secret', 'b-secret', 'Secret subpage', '[]', ${now - 100}, ${now - 100}, 'doc'),
          ('sp-draft', 'b-draft', 'Draft subpage', '[]', ${now - 100}, ${now - 100}, 'doc');
    `);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

function request(url) {
    return new Request(`https://blogs.elixpo.com${url}`);
}

async function withSession(userId, callback) {
    process.env.SESSION_SECRET = "subpage-visibility-test-secret";
    const cookie = await signSession({
        userId,
        sessionExpiresAt: Date.now() + 3600_000,
    });
    const previous = globalThis[COOKIES];
    globalThis[COOKIES] = new Map([["lixblogs_session", { value: cookie }]]);
    try {
        return await callback();
    } finally {
        if (previous === undefined) delete globalThis[COOKIES];
        else globalThis[COOKIES] = previous;
        delete process.env.SESSION_SECRET;
    }
}

async function getAs(userId, url) {
    return withSession(userId, async () => (await GET(request(url))).status);
}

let GET;

test(
    "subpages follow the parent post visibility rules",
    { skip },
    async () => {
        ({ GET } = await import("../app/api/subpages/route.js"));

        const { context } = setup();
        try {
            assert.equal(await getAs("u-free", "/api/subpages?id=sp-open"), 200);
            assert.equal(
                await getAs("u-free", "/api/subpages?blogId=b-open"),
                200,
            );

            assert.equal(await getAs("u-free", "/api/subpages?id=sp-draft"), 403);
            assert.equal(
                await getAs("u-free", "/api/subpages?blogId=b-draft"),
                403,
            );

            assert.equal(await getAs("u-free", "/api/subpages?id=sp-paid"), 403);
            assert.equal(
                await getAs("u-free", "/api/subpages?blogId=b-paid"),
                403,
            );
            assert.equal(await getAs("u-member", "/api/subpages?id=sp-paid"), 200);
            assert.equal(
                await getAs("u-member", "/api/subpages?blogId=b-paid"),
                200,
            );

            assert.equal(await getAs("u-free", "/api/subpages?id=sp-priv"), 403);
            assert.equal(
                await getAs("u-free", "/api/subpages?blogId=b-priv"),
                403,
            );
            assert.equal(
                await getAs("u-org-member", "/api/subpages?id=sp-priv"),
                200,
            );
            assert.equal(
                await getAs("u-org-member", "/api/subpages?blogId=b-priv"),
                200,
            );

            assert.equal(await getAs("u-member", "/api/subpages?id=sp-paid-priv"), 403);
            assert.equal(
                await getAs("u-member", "/api/subpages?blogId=b-paid-priv"),
                403,
            );

            assert.equal(
                await getAs("u-member", "/api/subpages?id=sp-secret"),
                403,
            );
            assert.equal(
                await getAs("u-member", "/api/subpages?blogId=b-secret"),
                403,
            );
            assert.equal(
                await getAs("u-author", "/api/subpages?id=sp-secret"),
                200,
            );
        } finally {
            context.restore();
        }
    },
);
