import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import test from "node:test";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { signSession } = await import("../lib/auth.js");
const { compressBlogContent } = await import("../lib/compress.js");

let DatabaseSync;
try {
    ({ DatabaseSync } = await import("node:sqlite"));
} catch {}
const skip = !DatabaseSync && "node:sqlite is not available on this runtime";

const COOKIES = Symbol.for("lixblogs.test.cookies");
const SECRET = "private-org-revision-timeline-test-secret";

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
    const secretRevision = compressBlogContent([
        { type: "paragraph", content: [{ type: "text", text: "Internal private org draft", styles: {} }] },
    ]);
    sqlite.exec(`
        INSERT INTO users (id, email, username, display_name, tier) VALUES
          ('u-author', 'author@example.com', 'author', 'Author', 'member'),
          ('u-outsider', 'outsider@example.com', 'outsider', 'Outsider', 'free'),
          ('u-org-member', 'orgmember@example.com', 'orgmember', 'Org Member', 'free');

        INSERT INTO orgs (id, slug, name, owner_id, visibility) VALUES
          ('org-priv', 'secret-team', 'Secret Team', 'u-author', 'private'),
          ('org-pub', 'open-team', 'Open Team', 'u-author', 'public');

        INSERT INTO org_members (org_id, user_id, role) VALUES
          ('org-priv', 'u-org-member', 'read');

        INSERT INTO blogs
          (id, slug, title, author_id, published_as, status, member_only, secret, published_at, deleted_at)
        VALUES
          ('b-priv', 'priv-post', 'Private Org Post', 'u-author', 'org:org-priv', 'published', 0, 0, ${now - 3600}, NULL),
          ('b-pub', 'pub-post', 'Public Org Post', 'u-author', 'org:org-pub', 'published', 0, 0, ${now - 3600}, NULL),
          ('b-personal', 'personal-post', 'Personal Post', 'u-author', 'personal', 'published', 0, 0, ${now - 3600}, NULL);

        INSERT INTO blog_versions (id, blog_id, content, label, created_by, created_at) VALUES
          ('v-priv-1', 'b-priv', '${secretRevision}', 'published', 'u-author', ${now - 3600}),
          ('v-priv-2', 'b-priv', '${secretRevision}', 'autosave', 'u-author', ${now - 1800}),
          ('v-pub-1', 'b-pub', '[]', 'published', 'u-author', ${now - 3600}),
          ('v-personal-1', 'b-personal', '[]', 'published', 'u-author', ${now - 3600});
    `);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

function request(url) {
    return new Request(`https://blogs.elixpo.com${url}`);
}

async function withSession(userId, callback) {
    process.env.SESSION_SECRET = SECRET;
    const previous = globalThis[COOKIES];
    if (userId) {
        const cookie = await signSession({
            userId,
            sessionExpiresAt: Date.now() + 3600_000,
        });
        globalThis[COOKIES] = new Map([["lixblogs_session", { value: cookie }]]);
    } else {
        globalThis[COOKIES] = new Map();
    }
    try {
        return await callback();
    } finally {
        if (previous === undefined) delete globalThis[COOKIES];
        else globalThis[COOKIES] = previous;
        delete process.env.SESSION_SECRET;
    }
}

async function timelineAs(userId, url) {
    return withSession(userId, async () => GET(request(url), { params: { slugid: url.split("/")[3] } }));
}

let GET;

test(
    "revision timeline hides private-org posts from non-members and keeps public history readable",
    { skip },
    async () => {
        ({ GET } = await import("../app/api/blogs/[slugid]/timeline/route.js"));

        const { context } = setup();
        try {
            // Signed-out visitors cannot list or fetch a private-org post's revisions.
            const anonList = await timelineAs(null, "/api/blogs/b-priv/timeline");
            assert.equal(anonList.status, 404);
            const anonRevision = await timelineAs(null, "/api/blogs/b-priv/timeline?version=v-priv-1");
            assert.equal(anonRevision.status, 404);
            assert.doesNotMatch(await anonRevision.text(), /Internal private org draft/);

            // Unrelated signed-in users are blocked too.
            const outsider = await timelineAs("u-outsider", "/api/blogs/b-priv/timeline?version=v-priv-1");
            assert.equal(outsider.status, 404);

            // Org members and the org owner can read the private history.
            const memberList = await timelineAs("u-org-member", "/api/blogs/b-priv/timeline");
            assert.equal(memberList.status, 200);
            assert.equal((await memberList.json()).versions.length, 2);
            const memberRevision = await timelineAs("u-org-member", "/api/blogs/b-priv/timeline?version=v-priv-1");
            assert.equal(memberRevision.status, 200);
            assert.match(await memberRevision.text(), /Internal private org draft/);
            const ownerRevision = await timelineAs("u-author", "/api/blogs/b-priv/timeline?version=v-priv-1");
            assert.equal(ownerRevision.status, 200);

            // Public-org and personal posts keep working for signed-out readers.
            assert.equal((await timelineAs(null, "/api/blogs/b-pub/timeline")).status, 200);
            assert.equal((await timelineAs(null, "/api/blogs/b-personal/timeline?version=v-personal-1")).status, 200);
        } finally {
            context.restore();
        }
    },
);
