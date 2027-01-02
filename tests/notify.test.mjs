import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { notify, notifyMany } from "../lib/notify.js";
import { sqliteD1 } from "./support/d1.mjs";

function migrationSql(name) {
    return fs.readFileSync(
        path.join(process.cwd(), "migrations", name),
        "utf8",
    );
}

function setup() {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA foreign_keys = ON;");
    sqlite.exec(`
		CREATE TABLE users (
			id TEXT PRIMARY KEY,
			email TEXT UNIQUE NOT NULL,
			username TEXT UNIQUE NOT NULL
		);
	`);
    sqlite.exec(migrationSql("0011_notifications.sql"));
    sqlite.exec(migrationSql("0036_notification_prefs.sql"));
    return { sqlite, db: sqliteD1(sqlite) };
}

function insertUser(sqlite, id, username = id) {
    sqlite
        .prepare("INSERT INTO users (id, email, username) VALUES (?, ?, ?)")
        .run(id, `${username}@example.com`, username);
}

function rows(sqlite, where = "", ...binds) {
    const sql = `SELECT user_id, type, actor_id, target_id FROM notifications${where ? ` WHERE ${where}` : ""} ORDER BY created_at ASC, rowid ASC`;
    return sqlite
        .prepare(sql)
        .all(...binds)
        .map((r) => ({ ...r }));
}

test("actor equal to recipient writes nothing", async () => {
    const { sqlite, db } = setup();
    insertUser(sqlite, "u1", "alice");

    await notify(db, {
        userId: "u1",
        actorId: "u1",
        type: "follow",
        actorName: "alice",
        targetUrl: "/alice",
    });

    assert.equal(rows(sqlite).length, 0);
});

test("preference 0 writes nothing; no preference row or 1 writes one row", async () => {
    const { sqlite, db } = setup();
    insertUser(sqlite, "u1", "alice");
    insertUser(sqlite, "u2", "bob");
    insertUser(sqlite, "u3", "carol");

    sqlite
        .prepare(
            "INSERT INTO notification_prefs (user_id, comment_enabled) VALUES (?, 0)",
        )
        .run("u1");
    sqlite
        .prepare(
            "INSERT INTO notification_prefs (user_id, comment_enabled) VALUES (?, 1)",
        )
        .run("u2");

    await notify(db, {
        userId: "u1",
        actorId: "u2",
        type: "comment",
        targetId: "b1",
    });
    await notify(db, {
        userId: "u2",
        actorId: "u1",
        type: "comment",
        targetId: "b1",
    });
    await notify(db, {
        userId: "u3",
        actorId: "u1",
        type: "comment",
        targetId: "b1",
    });

    assert.deepEqual(rows(sqlite), [
        { user_id: "u2", type: "comment", actor_id: "u1", target_id: "b1" },
        { user_id: "u3", type: "comment", actor_id: "u1", target_id: "b1" },
    ]);
});

test("type outside PREF_MAP is written without a preference lookup", async () => {
    const { sqlite, db } = setup();
    insertUser(sqlite, "u1", "alice");
    insertUser(sqlite, "u2", "bob");

    const dbWithoutPrefs = {
        prepare(sql) {
            if (sql.includes("notification_prefs")) {
                throw new Error("preference lookup should not happen");
            }
            return db.prepare(sql);
        },
    };

    await notify(dbWithoutPrefs, {
        userId: "u2",
        actorId: "u1",
        type: "badge_awarded",
        targetId: "badge-1",
        targetTitle: "First Post",
    });

    assert.deepEqual(rows(sqlite), [
        {
            user_id: "u2",
            type: "badge_awarded",
            actor_id: "u1",
            target_id: "badge-1",
        },
    ]);
});

test("dedupe writes one row per user/type/target; different target writes second; missing targetId writes every time", async () => {
    const { sqlite, db } = setup();
    insertUser(sqlite, "u1", "alice");
    insertUser(sqlite, "u2", "bob");

    const base = {
        userId: "u2",
        actorId: "u1",
        type: "blog_invite",
        targetId: "blog-1",
        dedupe: true,
    };

    await notify(db, base);
    await notify(db, base);
    await notify(db, { ...base, targetId: "blog-2" });
    await notify(db, { ...base, targetId: null });
    await notify(db, { ...base, targetId: null });

    const all = rows(sqlite, "type = ?", "blog_invite");
    assert.equal(all.length, 4);
    assert.deepEqual(
        all.map((r) => r.target_id),
        ["blog-1", "blog-2", null, null],
    );
});

test("database error is logged and never thrown", async () => {
    const brokenDb = {
        prepare() {
            throw new Error("db unavailable");
        },
    };
    const errors = [];
    const original = console.error;
    console.error = (...args) => errors.push(args);
    try {
        await assert.doesNotReject(() =>
            notify(brokenDb, {
                userId: "u2",
                actorId: "u1",
                type: "follow",
            }),
        );
    } finally {
        console.error = original;
    }

    assert.equal(errors.length, 1);
    assert.match(String(errors[0][0]), /Failed to create notification/);
    assert.match(String(errors[0][1]), /db unavailable/);
});

test("notifyMany skips the actor and notifies everyone else", async () => {
    const { sqlite, db } = setup();
    insertUser(sqlite, "u1", "actor");
    insertUser(sqlite, "u2", "bob");
    insertUser(sqlite, "u3", "carol");

    await notifyMany(db, ["u1", "u2", "u3", "u2"], {
        type: "blog_published",
        actorId: "u1",
        actorName: "actor",
        targetId: "blog-9",
        targetTitle: "Launch",
        targetUrl: "/actor/launch",
    });

    assert.deepEqual(rows(sqlite), [
        {
            user_id: "u2",
            type: "blog_published",
            actor_id: "u1",
            target_id: "blog-9",
        },
        {
            user_id: "u3",
            type: "blog_published",
            actor_id: "u1",
            target_id: "blog-9",
        },
        {
            user_id: "u2",
            type: "blog_published",
            actor_id: "u1",
            target_id: "blog-9",
        },
    ]);
});
