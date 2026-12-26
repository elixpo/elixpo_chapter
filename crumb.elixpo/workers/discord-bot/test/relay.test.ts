import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { handleFetch } from "../src/app.ts";
import { CLOSE, CrumbRelay, MAX_DEVICES, deviceLabel } from "../src/relay.ts";
import { fakeRelay, fakeSocket, fakeState, future, makeEnv, mockFetch, token } from "./helpers.ts";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

const relayRequest = (headers: Record<string, string> = {}) =>
  new Request("https://crumb-discord.test/relay", { headers: { upgrade: "websocket", ...headers } });

describe("HTTP surface", () => {
  test("only GET /relay and GET / exist; the old Discord routes are gone", async () => {
    assert.equal((await handleFetch(new Request("https://crumb-discord.test/"), makeEnv())).status, 200);
    for (const path of ["/interactions", "/install", "/event"]) {
      const res = await handleFetch(new Request(`https://crumb-discord.test${path}`), makeEnv());
      assert.equal(res.status, 404, path);
    }
    const post = await handleFetch(new Request("https://crumb-discord.test/interactions", { method: "POST", body: "{}" }), makeEnv());
    assert.equal(post.status, 405);
  });
});

describe("relay auth at the Worker (offline claims)", () => {
  test("no token, a malformed token, or a non-Bearer header is 401 and touches no Durable Object", async () => {
    for (const headers of [{}, { authorization: "Bearer nope" }, { authorization: `Basic ${token()}` }] as Record<string, string>[]) {
      const relay = fakeRelay();
      const res = await handleFetch(relayRequest(headers), makeEnv({ relay }));
      assert.equal(res.status, 401, JSON.stringify(headers));
      assert.equal(relay.calls.length, 0);
    }
  });

  test("wrong audience, client, issuer, type, scopes, or an expired token is 401", async () => {
    const bad = [
      { aud: "other.elixpo.com" },
      { client_id: "someone-else" },
      { iss: "https://evil.test" },
      { type: "refresh" },
      { scopes: ["openid"] },
      { exp: Math.floor(Date.now() / 1000) - 10 },
      { sub: "" },
    ];
    for (const claims of bad) {
      const relay = fakeRelay();
      const res = await handleFetch(relayRequest({ authorization: `Bearer ${token(claims)}` }), makeEnv({ relay }));
      assert.equal(res.status, 401, JSON.stringify(claims));
      assert.equal(relay.calls.length, 0);
    }
  });

  test("without ACCOUNTS_CLI_CLIENT_ID every token is refused (fail closed)", async () => {
    const res = await handleFetch(relayRequest({ authorization: `Bearer ${token()}` }), makeEnv({ ACCOUNTS_CLI_CLIENT_ID: "" }));
    assert.equal(res.status, 401);
  });

  test("a good token without an upgrade is 426", async () => {
    const req = new Request("https://crumb-discord.test/relay", { headers: { authorization: `Bearer ${token()}` } });
    assert.equal((await handleFetch(req, makeEnv())).status, 426);
  });

  test("a good token goes to the account's relay, with the account named", async () => {
    const relay = fakeRelay();
    await handleFetch(relayRequest({ authorization: `Bearer ${token()}` }), makeEnv({ relay }));
    assert.equal(relay.calls.length, 1);
    assert.equal(relay.calls[0].name, "acct-1");
    const forwarded = relay.calls[0].init as Request;
    assert.equal(new URL(forwarded.url).pathname, "/connect");
    assert.equal(forwarded.headers.get("x-crumb-account"), "acct-1");
  });
});

describe("relay auth in the Durable Object (accounts.elixpo)", () => {
  const connect = (relay: CrumbRelay, claims = {}, account = "acct-1") =>
    relay.fetch(new Request("https://relay.internal/connect", {
      headers: { upgrade: "websocket", authorization: `Bearer ${token(claims)}`, "x-crumb-account": account },
    }));

  test("accounts.elixpo refusing the token is 401", async () => {
    const accounts = mockFetch(() => new Response("{}", { status: 401 }));
    restore = accounts.restore;
    const res = await connect(new CrumbRelay(fakeState(), makeEnv()));
    assert.equal(res.status, 401);
    assert.equal(accounts.calls[0].url, "https://accounts.test/api/auth/me");
  });

  test("accounts.elixpo naming another subject is 401", async () => {
    restore = mockFetch(() => new Response(JSON.stringify({ id: "acct-2", email: "b@test" }))).restore;
    assert.equal((await connect(new CrumbRelay(fakeState(), makeEnv()))).status, 401);
  });

  test("a token for one account can't open another account's relay", async () => {
    const accounts = mockFetch(() => new Response(JSON.stringify({ id: "acct-1", email: "a@test" })));
    restore = accounts.restore;
    assert.equal((await connect(new CrumbRelay(fakeState(), makeEnv()), {}, "acct-2")).status, 401);
    assert.equal(accounts.calls.length, 0);
  });

  test("too many connections (bots included) is 429, before the upgrade", async () => {
    restore = mockFetch(() => new Response(JSON.stringify({ id: "acct-1", email: "a@test" }))).restore;
    const sockets = Array.from({ length: MAX_DEVICES }, (_, i) =>
      fakeSocket({ account: "acct-1", exp: future(), ready: true, role: i ? "user" : "bot", device: null }));
    assert.equal((await connect(new CrumbRelay(fakeState(sockets), makeEnv()))).status, 429);
  });

  test("a successful check is cached briefly, keyed by the token's hash", async () => {
    const accounts = mockFetch(() => new Response(JSON.stringify({ id: "acct-1", email: "a@test" })));
    restore = accounts.restore;
    const relay = new CrumbRelay(fakeState(), makeEnv());
    const t = token();
    assert.equal(await relay.verify(t, "acct-1", future()), true);
    assert.equal(await relay.verify(t, "acct-1", future()), true);
    assert.equal(accounts.calls.length, 1);
    for (const key of relay.verified.keys()) assert.ok(!key.includes(t) && key.length === 64);
  });
});

describe("connection basics", () => {
  test("ping gets pong; unknown types, bad JSON and messages before hello get errors", async () => {
    const ws = fakeSocket({ account: "acct-1", exp: future(), ready: false, role: null, device: null });
    const relay = new CrumbRelay(fakeState([ws]), makeEnv());
    for (const raw of ['{"type":"ping"}', '{"type":"post","request_id":"req-00001"}', "not json", "[1]"]) {
      await relay.webSocketMessage(ws as unknown as WebSocket, raw);
    }
    await relay.webSocketMessage(ws as unknown as WebSocket, '{"type":"hello","protocol":2}');
    await relay.webSocketMessage(ws as unknown as WebSocket, '{"type":"whatever"}');
    assert.deepEqual(ws.sent.map((m) => m.type === "error" ? m.code : m.type), ["pong", "not_ready", "bad_json", "bad_message", "hello_ok", "unknown_type"]);
  });

  test("protocol 1 (or anything but 2) is refused and closed", async () => {
    for (const protocol of [1, 3, "2", undefined]) {
      const ws = fakeSocket({ account: "acct-1", exp: future(), ready: false, role: null, device: null });
      await new CrumbRelay(fakeState([ws]), makeEnv()).webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "hello", protocol }));
      assert.equal(ws.sent[0].code, "unsupported_protocol", String(protocol));
      assert.equal(ws.sent[0].protocol, 2);
      assert.equal(ws.closed[0].code, CLOSE.protocol);
    }
  });

  test("an unknown role is refused", async () => {
    const ws = fakeSocket({ account: "acct-1", exp: future(), ready: false, role: null, device: null });
    await new CrumbRelay(fakeState([ws]), makeEnv()).webSocketMessage(ws as unknown as WebSocket, '{"type":"hello","protocol":2,"role":"admin"}');
    assert.equal(ws.sent[0].code, "bad_hello");
    assert.equal(ws.closed[0].code, CLOSE.protocol);
  });

  test("an expired sign-in is closed with 4001", async () => {
    const ws = fakeSocket({ account: "acct-1", exp: Math.floor(Date.now() / 1000) - 1, ready: true, role: "user", device: null });
    const relay = new CrumbRelay(fakeState([ws]), makeEnv());
    assert.equal(relay.sockets("user").length, 0);
    assert.equal(ws.closed[0].code, CLOSE.expired);
    await relay.webSocketMessage(ws as unknown as WebSocket, '{"type":"ping"}');
    assert.equal(ws.sent.length, 0);
  });

  test("device labels are short and printable", () => {
    assert.equal(deviceLabel("a".repeat(100))?.length, 64);
    assert.equal(deviceLabel("\n\t"), null);
    assert.equal(deviceLabel(42), null);
  });
});
