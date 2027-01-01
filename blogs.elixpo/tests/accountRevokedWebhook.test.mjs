import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { hmacHex } = await import("../lib/hmac.js");
const { purgeUser } = await import("../lib/purgeUser.js");
const { POST: accountRevokedPOST } = await import(
    "../app/api/webhooks/account-revoked/route.js"
);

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
    const db = sqliteD1(sqlite);
    const context = useRequestContext({ DB: db, KV: { get: async () => null, put: async () => {}, delete: async () => {} } });
    return { sqlite, db, context };
}

function insertUser(sqlite, id, username) {
    sqlite
        .prepare(
            `INSERT INTO users (id, email, username, display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, unixepoch(), unixepoch())`,
        )
        .run(id, `${username}@example.com`, username, username);
    sqlite
        .prepare(
            "INSERT INTO namespaces (name, owner_type, owner_id, created_at) VALUES (?, 'user', ?, unixepoch())",
        )
        .run(username, id);
}

async function signedWebhookRequest(secret, userId) {
    const raw = JSON.stringify({ user_id: userId });
    return new Request("https://blogs.elixpo.com/api/webhooks/account-revoked", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-webhook-event": "app.revoked",
            "x-webhook-timestamp": new Date().toISOString(),
            "x-webhook-signature": await hmacHex(raw, secret),
        },
        body: raw,
    });
}

test("account-revoked webhook completes purge when invite FK references the revoked user", async (t) => {
    const secret = "test-accounts-webhook-secret";
    process.env.ACCOUNTS_WEBHOOK_SECRET = secret;
    const { sqlite, context } = setup();
    t.after(() => context.restore());

    insertUser(sqlite, "u-owner", "owneruser");
    insertUser(sqlite, "u-admin", "adminuser");
    const now = Math.floor(Date.now() / 1000);
    sqlite
        .prepare(
            `INSERT INTO orgs (id, slug, name, owner_id, created_at, updated_at)
     VALUES ('org-1', 'team-org', 'Team Org', 'u-owner', ?, ?)`,
        )
        .run(now, now);
    sqlite
        .prepare(
            "INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES ('org-1', 'u-owner', 'admin', ?)",
        )
        .run(now);
    sqlite
        .prepare(
            `INSERT INTO org_member_invites (id, org_id, email, invited_by, invite_token)
     VALUES ('inv-1', 'org-1', 'bob@example.com', 'u-admin', 'tok-1')`,
        )
        .run();
    sqlite
        .prepare("INSERT INTO user_interests (user_id, tag) VALUES ('u-admin', 'tech')")
        .run();

    const res = await accountRevokedPOST(await signedWebhookRequest(secret, "u-admin"));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
        ok: true,
        userId: "u-admin",
        found: true,
        blogsDeleted: 0,
        orgsTransferred: 0,
        orgsDeleted: 0,
        mediaDeleted: 0,
    });

    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'u-admin'").get().n, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM namespaces WHERE name = 'adminuser'").get().n, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM user_interests WHERE user_id = 'u-admin'").get().n, 0);
    assert.equal(
        sqlite.prepare("SELECT invited_by FROM org_member_invites WHERE id = 'inv-1'").get().invited_by,
        "u-owner",
    );
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'u-owner'").get().n, 1);
});

test("failed user deletion never frees the username namespace", async () => {
    const { sqlite, db } = setup();

    insertUser(sqlite, "u-blocked", "blockeduser");
    sqlite.exec(`
        CREATE TRIGGER block_user_delete BEFORE DELETE ON users
        BEGIN SELECT RAISE(ABORT, 'blocked'); END;
    `);

    await assert.rejects(() => purgeUser(db, "u-blocked", { deleteMedia: false }));

    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'u-blocked'").get().n, 1);
    assert.equal(
        sqlite.prepare("SELECT COUNT(*) AS n FROM namespaces WHERE name = 'blockeduser'").get().n,
        1,
    );
});
