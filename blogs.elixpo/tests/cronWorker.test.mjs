import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import worker from "../worker/cron/index.js";

const env = {
    AUTOMATION_APP_URL: "https://lixblogs.pages.dev",
    APP_URL: "https://blogs.elixpo.com",
    CRON_SECRET: "test-cron-secret",
};

test("the hourly contest and weekly digest triggers call their authenticated endpoints", async (t) => {
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
        calls.push({ url: url.href, ...options });
        return Response.json({ ok: true });
    });
    t.mock.method(console, "log", () => {});

    await worker.scheduled({ cron: "7 * * * *" }, env);
    await worker.scheduled({ cron: "0 9 * * SUN" }, env);
    await worker.scheduled({ cron: "other" }, env);

    assert.deepEqual(
        calls.map((call) => call.url),
        ["https://lixblogs.pages.dev/api/cron/contests", "https://lixblogs.pages.dev/api/cron/weekly-digest"],
    );
    for (const call of calls) {
        assert.equal(call.headers.Authorization, `Bearer ${env.CRON_SECRET}`);
        assert.equal(call.redirect, "manual");
    }
});

test("a missing secret or HTTP failure fails the scheduled invocation", async (t) => {
    const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response("challenge", { status: 403 }));
    const event = { cron: "7 * * * *" };

    await assert.rejects(worker.scheduled(event, {}), /CRON_SECRET is not configured/);
    assert.equal(fetchMock.mock.callCount(), 0);
    await assert.rejects(worker.scheduled(event, env), /contests cron returned HTTP 403/);
});

test("the every-five-minute trigger calls the authenticated scheduled-posts endpoint", async (t) => {
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
        calls.push({ url: url.href, ...options });
        return Response.json({ ok: true, published: 0 });
    });
    t.mock.method(console, "log", () => {});

    await worker.scheduled({ cron: "*/5 * * * *" }, env);

    assert.deepEqual(calls.map((call) => call.url), ["https://lixblogs.pages.dev/api/cron/scheduled-posts"]);
    assert.equal(calls[0].headers.Authorization, `Bearer ${env.CRON_SECRET}`);
    assert.equal(calls[0].redirect, "manual");

    const wrangler = readFileSync(new URL("../worker/cron/wrangler.toml", import.meta.url), "utf8");
    assert.match(wrangler, /crons\s*=\s*\[[^\]]*"\*\/5 \* \* \* \*"/);
});
