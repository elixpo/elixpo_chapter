import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import test from "node:test";

import { memoryKV, sqliteD1, useRequestContext } from "./support/d1.mjs";

register(new URL("./support/platformLoader.mjs", import.meta.url));

const { getSession, signSession } = await import("../lib/auth.js");

let DatabaseSync;
try {
    ({ DatabaseSync } = await import("node:sqlite"));
} catch {}
const skip = !DatabaseSync && "node:sqlite is not available on this runtime";

const COOKIES = Symbol.for("lixblogs.test.cookies");
const SECRET = "collab-token-session-test-secret";

function applyMigrations(sqlite) {
    sqlite.exec("PRAGMA foreign_keys = ON;");
    const dir = path.join(process.cwd(), "migrations");
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
        sqlite.exec(fs.readFileSync(path.join(dir, file), "utf8"));
    }
}

function setup() {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    sqlite.exec(`
        INSERT INTO users (id, email, username, display_name) VALUES
            ('u-author', 'author@example.com', 'author', 'Author');
    `);
    const context = useRequestContext({ DB: sqliteD1(sqlite), KV: memoryKV() });
    return { sqlite, context };
}

async function withCookie(token, callback) {
    const previousSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = SECRET;
    const previous = globalThis[COOKIES];
    globalThis[COOKIES] = new Map([["lixblogs_session", { value: token }]]);
    try {
        return await callback();
    } finally {
        if (previous === undefined) delete globalThis[COOKIES];
        else globalThis[COOKIES] = previous;
        if (previousSecret === undefined) delete process.env.SESSION_SECRET;
        else process.env.SESSION_SECRET = previousSecret;
    }
}

async function collabToken(overrides = {}) {
    process.env.SESSION_SECRET = SECRET;
    try {
        return await signSession({
            purpose: "collab",
            blogId: "b-1",
            userId: "u-author",
            exp: Math.floor(Date.now() / 1000) + 3600,
            ...overrides,
        });
    } finally {
        delete process.env.SESSION_SECRET;
    }
}

test("a collaboration token is not accepted as an app session", async () => {
    const token = await collabToken();
    const session = await withCookie(token, () => getSession());
    assert.equal(session, null);
});

test("a collaboration token without an exp claim is still rejected", async () => {
    const token = await collabToken({ exp: undefined });
    const session = await withCookie(token, () => getSession());
    assert.equal(session, null);
});

test("normal session cookies still authenticate", async () => {
    process.env.SESSION_SECRET = SECRET;
    try {
        const legacy = await signSession({ userId: "u-author", sessionExpiresAt: Date.now() + 3600_000 });
        assert.equal((await withCookie(legacy, () => getSession()))?.userId, "u-author");

        const explicit = await signSession({
            purpose: "session",
            userId: "u-author",
            sessionExpiresAt: Date.now() + 3600_000,
        });
        assert.equal((await withCookie(explicit, () => getSession()))?.userId, "u-author");
    } finally {
        delete process.env.SESSION_SECRET;
    }
});

test("expired sessions and tokens with a past exp claim are rejected", async () => {
    process.env.SESSION_SECRET = SECRET;
    try {
        const expired = await signSession({ userId: "u-author", sessionExpiresAt: Date.now() - 1000 });
        assert.equal(await withCookie(expired, () => getSession()), null);

        const pastExp = await signSession({
            purpose: "session",
            userId: "u-author",
            sessionExpiresAt: Date.now() + 3600_000,
            exp: Math.floor(Date.now() / 1000) - 60,
        });
        assert.equal(await withCookie(pastExp, () => getSession()), null);
    } finally {
        delete process.env.SESSION_SECRET;
    }
});

test("a collaboration token cannot call session routes, a real session can", { skip }, async () => {
    const { GET } = await import("../app/api/settings/tokens/route.js");
    const { context } = setup();
    try {
        const token = await collabToken();
        const denied = await withCookie(token, () => GET());
        assert.equal(denied.status, 401);

        process.env.SESSION_SECRET = SECRET;
        const session = await signSession({ userId: "u-author", sessionExpiresAt: Date.now() + 3600_000 });
        delete process.env.SESSION_SECRET;
        const allowed = await withCookie(session, () => GET());
        assert.equal(allowed.status, 200);
    } finally {
        context.restore();
    }
});
