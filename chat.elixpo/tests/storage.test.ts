import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { GET as readAsset } from "@/app/api/assets/[id]/route";
import { GET as listAssets } from "@/app/api/assets/route";
import { GET as callback } from "@/app/api/integrations/cloudinary/callback/route";
import { GET as connect } from "@/app/api/integrations/cloudinary/connect/route";
import { POST as studio } from "@/app/api/studio/route";
import { POST as accountsWebhook } from "@/app/api/webhooks/accounts/route";
import {
  connectedAccount,
  connectionStatus,
  disconnect,
  setConnectionEnabled,
} from "@/lib/server/cloudinary-connection";
import { decryptSecret, encryptSecret, hmacSha256Hex } from "@/lib/server/crypto";
import { deleteAsset, saveAsset } from "@/lib/server/storage";
import { png, startMock } from "./mock-pollinations.mjs";
import { signIn, useMock, world } from "./setup";

let mock: Awaited<ReturnType<typeof startMock>>;
beforeAll(async () => {
  mock = await startMock(0);
});
afterAll(() => mock.close());
beforeEach(async () => {
  useMock(mock.url);
  mock.cloudinary.files.clear();
  mock.cloudinary.omitCloud = false;
  await signIn("u1");
});

const image = () => {
  const bytes = png(8);
  return {
    mime: "image/png",
    bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) as ArrayBuffer,
  };
};
const save = (userId = "u1") => saveAsset({ userId, media: image(), origin: "generated" });
const stored = () => [...mock.cloudinary.files.keys()];
const none = { params: Promise.resolve({}) };
const open = async (id: string, headers: Record<string, string> = {}) =>
  readAsset(new Request("https://chat.test/x", { headers: { cookie: "elixpo_session=token-u1", ...headers } }), {
    params: Promise.resolve({ id }),
  });

/** Walks the whole OAuth flow the way a browser does. */
async function connectCloudinary(user = "u1", query = "") {
  const session = `elixpo_session=token-${user}`;
  const first = await connect(new Request(`https://chat.test/c${query}`, { headers: { cookie: session } }), none);
  const answer = await fetch(first.headers.get("location") as string, { redirect: "manual" });
  const pending = first.headers.get("set-cookie")?.split(";")[0];
  const last = await callback(
    new Request(answer.headers.get("location") as string, { headers: { cookie: `${session}; ${pending}` } }),
    none,
  );
  return last.headers.get("location")?.split("cloudinary=")[1];
}

test("a file is stored privately in Elixpo's account and read back whole or in part", async () => {
  const row = await save();
  expect(stored()).toEqual([`/platform/image/authenticated/elixpo-chat/u1/${row.id}`]);
  const whole = await open(row.id);
  expect(new Uint8Array(await whole.arrayBuffer())).toEqual(new Uint8Array(image().bytes));
  const part = await open(row.id, { range: "bytes=1-3" });
  expect([part.status, await part.text(), part.headers.get("content-range")]).toEqual([
    206,
    "PNG",
    `bytes 1-3/${row.size}`,
  ]);
  await deleteAsset("u1", row.id);
  expect(stored()).toEqual([]);
});

test("text files stay in the database", async () => {
  const row = await saveAsset({
    userId: "u1",
    media: { bytes: new ArrayBuffer(9), mime: "text/plain" },
    origin: "upload",
    textContent: "héllo",
  });
  expect(stored()).toEqual([]);
  const response = await open(row.id);
  expect([await response.text(), response.headers.get("content-length")]).toEqual(["héllo", "6"]);
});

test("connecting a personal Cloudinary moves new files there, and switching off moves them back", async () => {
  const before = await save();
  expect(await connectCloudinary()).toBe("connected");
  expect(await connectionStatus("u1")).toEqual({
    available: true,
    connected: true,
    enabled: true,
    cloudName: "my-cloud",
  });
  const personal = await save();
  expect(stored()[1]).toBe(`/my-cloud/image/upload/elixpo-chat/${personal.id}`);
  await setConnectionEnabled("u1", false);
  expect((await save()).storage).toBe("platform");
  // Files stay readable wherever they were saved.
  for (const row of [before, personal]) expect((await open(row.id)).status).toBe(200);
  await deleteAsset("u1", personal.id);
  expect(stored()).toHaveLength(2);
});

test("tokens are encrypted and tied to their owner", async () => {
  await connectCloudinary();
  const row = world.sql.prepare("SELECT * FROM cloudinary_connections").get();
  expect(JSON.stringify(row)).not.toMatch(/access-\d|refresh-\d/);
  const sealed = await encryptSecret("key", "value", "u1");
  expect(await decryptSecret("key", sealed, "u1")).toBe("value");
  await expect(decryptSecret("key", sealed, "u2")).rejects.toThrow();
});

test("an expired token is refreshed once, even by several requests together", async () => {
  await connectCloudinary();
  world.sql.exec("UPDATE cloudinary_connections SET access_token_expires_at = 0");
  const issued = mock.cloudinary.issued;
  const accounts = await Promise.all([1, 2, 3].map(() => connectedAccount("u1")));
  expect(mock.cloudinary.issued).toBe(issued + 1);
  expect(new Set(accounts.map((a) => JSON.stringify(a))).size).toBe(1);
});

test("a broken connection is an error, never a silent save to Elixpo", async () => {
  await connectCloudinary();
  mock.cloudinary.tokens.clear();
  await expect(save()).rejects.toMatchObject({ code: "storage_failed" });
  world.sql.exec("UPDATE cloudinary_connections SET access_token_expires_at = 0");
  mock.cloudinary.refreshTokens.clear();
  await expect(save()).rejects.toMatchObject({ code: "storage_unavailable" });
  expect(stored()).toEqual([]);
});

test("disconnecting revokes access but keeps the person's files", async () => {
  await connectCloudinary();
  const row = await save();
  await disconnect("u1");
  expect(mock.cloudinary.revoked.at(-1)).toMatch(/^refresh-/);
  expect((await open(row.id)).status).toBe(200);
  await deleteAsset("u1", row.id);
  expect(stored()).toHaveLength(1);
  expect((await open(row.id)).status).toBe(404);
});

test("the callback refuses another person's request and a changed state", async () => {
  await signIn("u2");
  const first = await connect(
    new Request("https://chat.test/c", { headers: { cookie: "elixpo_session=token-u1" } }),
    none,
  );
  const pending = first.headers.get("set-cookie")?.split(";")[0];
  const state = new URL(first.headers.get("location") as string).searchParams.get("state");
  const back = async (user: string, value: string | null) =>
    (
      await callback(
        new Request(`https://chat.test/cb?code=good-code&state=${value}`, {
          headers: { cookie: `elixpo_session=token-${user}; ${pending}` },
        }),
        none,
      )
    ).headers.get("location");
  expect(await back("u2", state)).toContain("expired");
  expect(await back("u1", "other")).toContain("expired");
  expect((await connectionStatus("u1")).connected).toBe(false);
});

test("a grant without a cloud name asks for it", async () => {
  mock.cloudinary.omitCloud = true;
  expect(await connectCloudinary()).toBe("unknown_cloud");
  expect(await connectCloudinary("u1", "?cloud_name=typed-cloud")).toBe("connected");
  expect((await connectionStatus("u1")).cloudName).toBe("typed-cloud");
});

test("deleting an Elixpo account erases our copies and leaves their own Cloudinary alone", async () => {
  await signIn("u2");
  await save();
  const other = await save("u2");
  await connectCloudinary();
  const personal = await save();
  world.env.ELIXPO_ACCOUNTS_WEBHOOK_SECRET = "s";
  world.sql.exec(`
    INSERT INTO conversations (id, user_id, title, model, created_at, updated_at) VALUES ('c1','u1','t','quick',0,0), ('c2','u2','t','quick',0,0);
    INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('m1','c1','user','x',0), ('m2','c2','user','y',0);
    INSERT INTO memories (id, user_id, content, created_at) VALUES ('y1','u1','f',0);
  `);
  const body = JSON.stringify({ event: "user.deleted", user_id: "u1" });
  const at = String(Math.floor(Date.now() / 1000));
  const response = await accountsWebhook(
    new Request("https://chat.test/hook", {
      method: "POST",
      body,
      headers: {
        "x-elixpo-event": "user.deleted",
        "x-elixpo-timestamp": at,
        "x-elixpo-signature": `sha256=${await hmacSha256Hex("s", `${at}.${body}`)}`,
      },
    }),
  );
  expect(response.status).toBe(200);
  const count = (table: string) => world.sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n;
  expect(["users", "conversations", "messages", "assets", "memories", "cloudinary_connections"].map(count)).toEqual([
    1, 1, 1, 1, 0, 0,
  ]);
  expect(stored()).toEqual([
    `/platform/image/authenticated/elixpo-chat/u2/${other.id}`,
    `/my-cloud/image/upload/elixpo-chat/${personal.id}`,
  ]);
});

test("files are found by name or description, only among a person's own", async () => {
  await signIn("u2");
  await saveAsset({ userId: "u1", media: image(), origin: "generated", prompt: "A red Lighthouse" });
  await saveAsset({ userId: "u1", media: image(), origin: "generated", prompt: "a boat" });
  await saveAsset({ userId: "u2", media: image(), origin: "generated", prompt: "a lighthouse at sea" });
  const find = async (query: string) => {
    const response = await listAssets(
      new Request(`https://chat.test/api/assets?${query}`, { headers: { cookie: "elixpo_session=token-u1" } }),
      none,
    );
    return ((await response.json()) as { assets: { prompt: string }[] }).assets.map((a) => a.prompt);
  };
  expect(await find("q=lighthouse")).toEqual(["A red Lighthouse"]);
  expect(await find("sort=name")).toEqual(["a boat", "A red Lighthouse"]);
  expect(await find("sort=name&offset=1")).toEqual(["A red Lighthouse"]);
});

test("Studio makes images and video only", async () => {
  const response = await studio(
    new Request("https://chat.test/api/studio", {
      method: "POST",
      headers: { cookie: "elixpo_session=token-u1", origin: "https://chat.test", host: "chat.test" },
      body: JSON.stringify({ mode: "speech", prompt: "hello" }),
    }),
    none,
  );
  expect(response.status).toBe(400);
  expect(stored()).toHaveLength(0);
});
