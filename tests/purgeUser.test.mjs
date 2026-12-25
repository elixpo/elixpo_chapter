import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sqliteD1 } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { purgeUser } = await import("../lib/purgeUser.js");

function applyMigrations(sqlite) {
    sqlite.exec("PRAGMA foreign_keys = ON;");
    const dir = path.join(process.cwd(), "migrations");
    const files = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".sql"))
        .sort();
    for (const file of files) {
        const sql = fs.readFileSync(path.join(dir, file), "utf8");
        sqlite.exec(sql);
    }
}

function setup() {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const db = sqliteD1(sqlite);
    return { sqlite, db };
}

function insertUser(
    sqlite,
    { id, username, email = `${username}@example.com` },
) {
    sqlite
        .prepare(
            `INSERT INTO users (id, email, username, display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, unixepoch(), unixepoch())`,
        )
        .run(id, email, username, username);
}

function insertNamespace(sqlite, name, ownerType, ownerId) {
    sqlite
        .prepare(
            "INSERT INTO namespaces (name, owner_type, owner_id, created_at) VALUES (?, ?, ?, unixepoch())",
        )
        .run(name.toLowerCase(), ownerType, ownerId);
}

function insertBlog(
    sqlite,
    {
        id,
        authorId,
        publishedAs = "personal",
        title = "Title",
        status = "draft",
    },
) {
    const now = Math.floor(Date.now() / 1000);
    sqlite
        .prepare(
            `INSERT INTO blogs (id, slug, title, author_id, published_as, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, `${id}-slug`, title, authorId, publishedAs, status, now, now);
}

function count(sqlite, table, where = "", ...binds) {
    const sql = `SELECT COUNT(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ""}`;
    return sqlite.prepare(sql).get(...binds).n;
}

test("unknown user returns found:false and changes nothing", async () => {
    const { sqlite, db } = setup();
    insertUser(sqlite, { id: "u-keep", username: "keeper" });
    insertNamespace(sqlite, "keeper", "user", "u-keep");
    insertBlog(sqlite, { id: "b-keep", authorId: "u-keep" });

    const result = await purgeUser(db, "u-missing", { deleteMedia: false });

    assert.deepEqual(result, {
        userId: "u-missing",
        found: false,
        blogsDeleted: 0,
        orgsTransferred: 0,
        orgsDeleted: 0,
        mediaDeleted: 0,
    });
    assert.equal(count(sqlite, "users", "id = ?", "u-keep"), 1);
    assert.equal(count(sqlite, "blogs", "id = ?", "b-keep"), 1);
    assert.equal(count(sqlite, "namespaces", "name = ?", "keeper"), 1);
});

test("purges a user with blogs/comments/replies/likes/follows/notifications and preserves other users rows", async () => {
    const { sqlite, db } = setup();

    insertUser(sqlite, { id: "u-victim", username: "victim" });
    insertUser(sqlite, { id: "u-other", username: "other" });
    insertNamespace(sqlite, "victim", "user", "u-victim");
    insertNamespace(sqlite, "other", "user", "u-other");

    insertBlog(sqlite, {
        id: "b-victim",
        authorId: "u-victim",
        title: "Victim Post",
    });
    insertBlog(sqlite, {
        id: "b-other",
        authorId: "u-other",
        title: "Other Post",
    });

    const now = Math.floor(Date.now() / 1000);

    sqlite
        .prepare(
            `INSERT INTO comments (id, blog_id, user_id, parent_id, content, created_at, updated_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?)`,
        )
        .run("c-victim", "b-other", "u-victim", "victim comment", now, now);
    sqlite
        .prepare(
            `INSERT INTO comments (id, blog_id, user_id, parent_id, content, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
            "c-reply",
            "b-other",
            "u-other",
            "c-victim",
            "reply from other",
            now,
            now,
        );
    sqlite
        .prepare(
            `INSERT INTO comments (id, blog_id, user_id, parent_id, content, created_at, updated_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?)`,
        )
        .run(
            "c-on-victim-blog",
            "b-victim",
            "u-other",
            "other on victim blog",
            now,
            now,
        );

    sqlite
        .prepare(
            "INSERT INTO likes (blog_id, user_id, created_at) VALUES (?, ?, ?)",
        )
        .run("b-other", "u-victim", now);
    sqlite
        .prepare(
            "INSERT INTO likes (blog_id, user_id, created_at) VALUES (?, ?, ?)",
        )
        .run("b-victim", "u-other", now);

    sqlite
        .prepare(
            "INSERT INTO follows (follower_id, following_id, created_at) VALUES (?, ?, ?)",
        )
        .run("u-victim", "u-other", now);
    sqlite
        .prepare(
            "INSERT INTO follows (follower_id, following_id, created_at) VALUES (?, ?, ?)",
        )
        .run("u-other", "u-victim", now);

    sqlite
        .prepare(
            `INSERT INTO notifications (id, user_id, type, actor_id, actor_name, target_id, created_at)
     VALUES (?, ?, 'follow', ?, 'x', ?, ?)`,
        )
        .run("n-to-victim", "u-victim", "u-other", "t1", now);
    sqlite
        .prepare(
            `INSERT INTO notifications (id, user_id, type, actor_id, actor_name, target_id, created_at)
     VALUES (?, ?, 'follow', ?, 'x', ?, ?)`,
        )
        .run("n-from-victim", "u-other", "u-victim", "t2", now);
    sqlite
        .prepare(
            `INSERT INTO notifications (id, user_id, type, actor_name, target_id, created_at)
     VALUES (?, ?, 'system', 'sys', ?, ?)`,
        )
        .run("n-keep", "u-other", "t3", now);

    sqlite
        .prepare("INSERT INTO blog_tags (blog_id, tag) VALUES (?, ?)")
        .run("b-victim", "tech");
    sqlite
        .prepare("INSERT INTO blog_tags (blog_id, tag) VALUES (?, ?)")
        .run("b-other", "keep");
    sqlite
        .prepare(
            "INSERT INTO bookmarks (user_id, blog_id, created_at) VALUES (?, ?, ?)",
        )
        .run("u-victim", "b-other", now);
    sqlite
        .prepare(
            "INSERT INTO bookmarks (user_id, blog_id, created_at) VALUES (?, ?, ?)",
        )
        .run("u-other", "b-victim", now);

    sqlite
        .prepare(
            `INSERT INTO media_uploads (id, user_id, blog_id, cloudinary_public_id, size_bytes, media_type, created_at)
     VALUES (?, ?, ?, ?, 100, 'image', ?)`,
        )
        .run("m-victim", "u-victim", "b-victim", "p/victim-1", now);
    sqlite
        .prepare(
            `INSERT INTO media_uploads (id, user_id, blog_id, cloudinary_public_id, size_bytes, media_type, created_at)
     VALUES (?, ?, ?, ?, 100, 'image', ?)`,
        )
        .run("m-other", "u-other", "b-other", "p/other-1", now);

    sqlite
        .prepare(
            `INSERT INTO reports (id, blog_id, reporter_id, reason, created_at) VALUES (?, ?, ?, 'spam', ?)`,
        )
        .run("r1", "b-other", "u-victim", now);
    sqlite
        .prepare(
            `INSERT INTO blog_views (blog_id, user_id, created_at) VALUES (?, ?, ?)`,
        )
        .run("b-other", "u-victim", now);

    const result = await purgeUser(db, "u-victim", { deleteMedia: false });

    assert.equal(result.found, true);
    assert.equal(result.blogsDeleted, 1);
    assert.equal(result.orgsTransferred, 0);
    assert.equal(result.orgsDeleted, 0);

    assert.equal(count(sqlite, "users", "id = ?", "u-victim"), 0);
    assert.equal(count(sqlite, "namespaces", "name = ?", "victim"), 0);
    assert.equal(count(sqlite, "blogs", "id = ?", "b-victim"), 0);
    assert.equal(count(sqlite, "comments", "user_id = ?", "u-victim"), 0);
    assert.equal(count(sqlite, "comments", "blog_id = ?", "b-victim"), 0);
    assert.equal(count(sqlite, "likes", "user_id = ?", "u-victim"), 0);
    assert.equal(count(sqlite, "bookmarks", "user_id = ?", "u-victim"), 0);
    assert.equal(
        count(
            sqlite,
            "follows",
            "follower_id = ? OR following_id = ?",
            "u-victim",
            "u-victim",
        ),
        0,
    );
    assert.equal(
        count(
            sqlite,
            "notifications",
            "user_id = ? OR actor_id = ?",
            "u-victim",
            "u-victim",
        ),
        0,
    );
    assert.equal(count(sqlite, "media_uploads", "user_id = ?", "u-victim"), 0);
    assert.equal(count(sqlite, "blog_tags", "blog_id = ?", "b-victim"), 0);

    assert.equal(count(sqlite, "users", "id = ?", "u-other"), 1);
    assert.equal(count(sqlite, "namespaces", "name = ?", "other"), 1);
    assert.equal(count(sqlite, "blogs", "id = ?", "b-other"), 1);
    assert.equal(
        count(
            sqlite,
            "blog_tags",
            "blog_id = ? AND tag = ?",
            "b-other",
            "keep",
        ),
        1,
    );
    assert.equal(count(sqlite, "media_uploads", "id = ?", "m-other"), 1);
    assert.equal(count(sqlite, "notifications", "id = ?", "n-keep"), 1);

    const reply = sqlite
        .prepare(
            "SELECT parent_id, user_id, content FROM comments WHERE id = ?",
        )
        .get("c-reply");
    assert.ok(reply);
    assert.equal(reply.user_id, "u-other");
    assert.equal(reply.parent_id, null);

    const report = sqlite
        .prepare("SELECT reporter_id FROM reports WHERE id = ?")
        .get("r1");
    assert.ok(report);
    assert.equal(report.reporter_id, null);
    const view = sqlite
        .prepare(
            "SELECT user_id FROM blog_views WHERE blog_id = ? AND user_id IS NULL",
        )
        .get("b-other");
    assert.ok(view);
});

test("owned org with another admin is transferred (owner/role checked, org kept)", async () => {
    const { sqlite, db } = setup();

    insertUser(sqlite, { id: "u-owner", username: "owneruser" });
    insertUser(sqlite, { id: "u-admin", username: "adminuser" });
    insertNamespace(sqlite, "owneruser", "user", "u-owner");
    insertNamespace(sqlite, "adminuser", "user", "u-admin");

    const now = Math.floor(Date.now() / 1000);
    sqlite
        .prepare(
            `INSERT INTO orgs (id, slug, name, owner_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("org-1", "my-org", "My Org", "u-owner", now, now);
    insertNamespace(sqlite, "my-org", "org", "org-1");

    sqlite
        .prepare(
            "INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)",
        )
        .run("org-1", "u-owner", "admin", now);
    sqlite
        .prepare(
            "INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)",
        )
        .run("org-1", "u-admin", "admin", now);

    sqlite
        .prepare(
            `INSERT INTO collections (id, org_id, slug, name, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("col-1", "org-1", "col", "Collection", "u-owner", now, now);
    sqlite
        .prepare(
            `INSERT INTO org_invites (id, org_id, created_by, role, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("inv-1", "org-1", "u-owner", "write", now, now + 3600);

    insertBlog(sqlite, {
        id: "b-org",
        authorId: "u-owner",
        publishedAs: "org:org-1",
        title: "Org Blog",
    });

    const result = await purgeUser(db, "u-owner", { deleteMedia: false });

    assert.equal(result.found, true);
    assert.equal(result.orgsTransferred, 1);
    assert.equal(result.orgsDeleted, 0);
    assert.equal(result.blogsDeleted, 1);

    const org = sqlite
        .prepare("SELECT owner_id, slug FROM orgs WHERE id = ?")
        .get("org-1");
    assert.ok(org);
    assert.equal(org.owner_id, "u-admin");
    assert.equal(org.slug, "my-org");

    const heirMember = sqlite
        .prepare(
            "SELECT role FROM org_members WHERE org_id = ? AND user_id = ?",
        )
        .get("org-1", "u-admin");
    assert.ok(heirMember);
    assert.equal(heirMember.role, "admin");

    const ownerMember = sqlite
        .prepare(
            "SELECT 1 AS ok FROM org_members WHERE org_id = ? AND user_id = ?",
        )
        .get("org-1", "u-owner");
    assert.equal(ownerMember, undefined);

    const col = sqlite
        .prepare("SELECT created_by FROM collections WHERE id = ?")
        .get("col-1");
    assert.equal(col.created_by, "u-admin");
    const inv = sqlite
        .prepare("SELECT created_by FROM org_invites WHERE id = ?")
        .get("inv-1");
    assert.equal(inv.created_by, "u-admin");

    assert.equal(
        count(
            sqlite,
            "namespaces",
            "name = ? AND owner_type = ?",
            "my-org",
            "org",
        ),
        1,
    );
    assert.equal(count(sqlite, "users", "id = ?", "u-owner"), 0);
});

test("solo org is deleted with its collections and invites", async () => {
    const { sqlite, db } = setup();

    insertUser(sqlite, { id: "u-solo", username: "solouser" });
    insertUser(sqlite, { id: "u-outsider", username: "outsider" });
    insertNamespace(sqlite, "solouser", "user", "u-solo");
    insertNamespace(sqlite, "outsider", "user", "u-outsider");

    const now = Math.floor(Date.now() / 1000);
    sqlite
        .prepare(
            `INSERT INTO orgs (id, slug, name, owner_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("org-solo", "solo-org", "Solo Org", "u-solo", now, now);
    insertNamespace(sqlite, "solo-org", "org", "org-solo");
    sqlite
        .prepare(
            "INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)",
        )
        .run("org-solo", "u-solo", "admin", now);

    insertBlog(sqlite, {
        id: "b-solo-org",
        authorId: "u-solo",
        publishedAs: "org:org-solo",
        title: "Solo Org Post",
    });
    sqlite
        .prepare("INSERT INTO blog_tags (blog_id, tag) VALUES (?, ?)")
        .run("b-solo-org", "solo");
    sqlite
        .prepare(
            `INSERT INTO collections (id, org_id, slug, name, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("col-solo", "org-solo", "c", "C", "u-solo", now, now);
    sqlite
        .prepare(
            `INSERT INTO org_invites (id, org_id, created_by, role, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("inv-solo", "org-solo", "u-solo", "write", now, now + 3600);

    insertBlog(sqlite, {
        id: "b-outsider",
        authorId: "u-outsider",
        title: "Outsider",
    });

    const result = await purgeUser(db, "u-solo", { deleteMedia: false });

    assert.equal(result.found, true);
    assert.equal(result.orgsDeleted, 1);
    assert.equal(result.orgsTransferred, 0);

    assert.equal(count(sqlite, "orgs", "id = ?", "org-solo"), 0);
    assert.equal(count(sqlite, "org_members", "org_id = ?", "org-solo"), 0);
    assert.equal(count(sqlite, "collections", "id = ?", "col-solo"), 0);
    assert.equal(count(sqlite, "org_invites", "id = ?", "inv-solo"), 0);
    assert.equal(count(sqlite, "blogs", "id = ?", "b-solo-org"), 0);
    assert.equal(count(sqlite, "blog_tags", "blog_id = ?", "b-solo-org"), 0);
    assert.equal(count(sqlite, "namespaces", "name = ?", "solo-org"), 0);
    assert.equal(count(sqlite, "namespaces", "name = ?", "solouser"), 0);
    assert.equal(count(sqlite, "users", "id = ?", "u-solo"), 0);

    assert.equal(count(sqlite, "users", "id = ?", "u-outsider"), 1);
    assert.equal(count(sqlite, "blogs", "id = ?", "b-outsider"), 1);
});

test("running purge twice is a no-op (idempotent)", async () => {
    const { sqlite, db } = setup();

    insertUser(sqlite, { id: "u-once", username: "onceuser" });
    insertNamespace(sqlite, "onceuser", "user", "u-once");
    insertBlog(sqlite, { id: "b-once", authorId: "u-once", title: "Once" });

    const first = await purgeUser(db, "u-once", { deleteMedia: false });
    assert.equal(first.found, true);
    assert.equal(first.blogsDeleted, 1);
    assert.equal(count(sqlite, "users", "id = ?", "u-once"), 0);

    const second = await purgeUser(db, "u-once", { deleteMedia: false });
    assert.deepEqual(second, {
        userId: "u-once",
        found: false,
        blogsDeleted: 0,
        orgsTransferred: 0,
        orgsDeleted: 0,
        mediaDeleted: 0,
    });

    assert.equal(count(sqlite, "users"), 0);
    assert.equal(count(sqlite, "blogs"), 0);
    assert.equal(count(sqlite, "namespaces"), 0);
});
