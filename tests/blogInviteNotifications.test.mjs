import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sqliteD1 } from "./support/d1.mjs";

const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === "./blogUrl" || specifier === "./notify") {
            return nextResolve(`${specifier}.js`, context);
        }
        return nextResolve(specifier, context);
    },
});
const { notifyPendingBlogCollaborators } = await import(
    "../lib/blogInviteNotifications.js"
);
hooks.deregister();

function setup(t) {
    const sqlite = new DatabaseSync(":memory:");
    t.after(() => sqlite.close());
    sqlite.exec(`
        CREATE TABLE users (
            id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL,
            display_name TEXT, avatar_url TEXT
        );
        CREATE TABLE orgs (id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL);
        CREATE TABLE collections (
            id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
            slug TEXT NOT NULL, UNIQUE(org_id, slug)
        );
        CREATE TABLE blogs (
            id TEXT PRIMARY KEY, slugid TEXT, slug TEXT NOT NULL, title TEXT,
            author_id TEXT NOT NULL REFERENCES users(id),
            published_as TEXT NOT NULL DEFAULT 'personal',
            status TEXT NOT NULL DEFAULT 'draft',
            collection_id TEXT REFERENCES collections(id) ON DELETE SET NULL,
            secret INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE blog_co_authors (
            blog_id TEXT NOT NULL REFERENCES blogs(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES users(id),
            status TEXT NOT NULL DEFAULT 'pending',
            PRIMARY KEY (blog_id, user_id)
        );
        INSERT INTO users (id, username, display_name) VALUES
            ('author', 'maya', 'Maya Chen'), ('editor', 'eli', 'Eli Park'),
            ('a', 'ana', NULL), ('b', 'ben', NULL),
            ('c', 'cam', NULL), ('d', 'dee', NULL);
        INSERT INTO blogs (id, slugid, slug, title, author_id)
            VALUES ('post', 'short', 'field-notes', 'Field Notes', 'author');
        INSERT INTO blog_co_authors (blog_id, user_id, status) VALUES
            ('post', 'a', 'pending'), ('post', 'b', 'pending'),
            ('post', 'c', 'accepted'), ('post', 'd', 'declined');
    `);
    for (const file of [
        "0011_notifications.sql",
        "0036_notification_prefs.sql",
    ]) {
        sqlite.exec(
            readFileSync(
                new URL(`../migrations/${file}`, import.meta.url),
                "utf8",
            ),
        );
    }
    return { sqlite, db: sqliteD1(sqlite) };
}

test("drafts send no invitations even with pending co-authors", async (t) => {
    const { sqlite, db } = setup(t);
    assert.equal(await notifyPendingBlogCollaborators(db, "post"), 0);
    assert.deepEqual(sqlite.prepare("SELECT * FROM notifications").all(), []);
});

test("publishing invites only pending co-authors once and defaults to the author", async (t) => {
    const { sqlite, db } = setup(t);
    sqlite.exec("UPDATE blogs SET status = 'published'");
    assert.equal(await notifyPendingBlogCollaborators(db, "post"), 2);
    const invitations = sqlite.prepare(
        "SELECT * FROM notifications ORDER BY user_id",
    );
    const first = invitations.all();
    assert.deepEqual(
        first.map((row) => row.user_id),
        ["a", "b"],
    );
    for (const row of first) {
        assert.equal(row.type, "blog_invite");
        assert.equal(row.actor_id, "author");
        assert.equal(row.actor_name, "Maya Chen");
        assert.equal(row.target_id, "post");
        assert.equal(row.target_title, "Field Notes");
        assert.equal(row.target_url, "/maya/field-notes?invite=post");
    }
    await notifyPendingBlogCollaborators(db, "post");
    assert.deepEqual(invitations.all(), first);
});

test("unlisted org posts repair old invites and use the collection path for new ones", async (t) => {
    const { sqlite, db } = setup(t);
    sqlite.exec(`
        INSERT INTO orgs VALUES ('org1', 'press');
        INSERT INTO collections VALUES ('col1', 'org1', 'science');
        UPDATE blogs SET status = 'unlisted', published_as = 'org:org1', collection_id = 'col1';
        INSERT INTO notifications (id, user_id, type, target_id, target_title, target_url)
            VALUES ('old', 'a', 'blog_invite', 'post', 'Draft', '/maya/draft');
    `);
    await notifyPendingBlogCollaborators(db, "post", "editor");
    const rows = sqlite
        .prepare("SELECT * FROM notifications ORDER BY user_id")
        .all();
    assert.deepEqual(
        rows.map((row) => row.user_id),
        ["a", "b"],
    );
    assert.equal(rows[0].id, "old");
    assert.equal(rows[1].actor_id, "editor");
    for (const row of rows) {
        assert.equal(row.target_title, "Field Notes");
        assert.equal(row.target_url, "/press/science/field-notes?invite=post");
    }
});

test("secret invite links omit the author's handle", async (t) => {
    const { sqlite, db } = setup(t);
    sqlite.exec("UPDATE blogs SET status = 'published', secret = 1");
    await notifyPendingBlogCollaborators(db, "post");
    const rows = sqlite.prepare("SELECT target_url FROM notifications").all();
    assert.equal(rows.length, 2);
    for (const row of rows) {
        assert.equal(row.target_url, "/post?invite=post");
    }
});
