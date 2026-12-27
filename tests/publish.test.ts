import { beforeEach, expect, test, vi } from "vitest";
import { PUT as publish, GET as state, DELETE as unpublish } from "@/app/api/artifacts/[id]/publish/route";
import { POST as restore, GET as versions } from "@/app/api/artifacts/[id]/versions/route";
import { GET as readFile } from "@/app/api/assets/[id]/route";
import { POST as moderate } from "@/app/api/moderation/published/[slug]/route";
import { GET as reports } from "@/app/api/moderation/reports/route";
import { POST as copy } from "@/app/api/published/[slug]/copy/route";
import { POST as report } from "@/app/api/published/[slug]/report/route";
import { GET as list } from "@/app/api/published/route";
import { createArtifact, getArtifact, updateArtifact } from "@/lib/agent/artifacts";
import type { ArtifactRef } from "@/lib/agent/events";
import { branchChat } from "@/lib/chat/branch";
import { createConversation, saveMessage } from "@/lib/chat/db";
import { removeChat } from "@/lib/chat/remove";
import { frameDocument, POLICY } from "@/lib/publish/frame";
import { handlePages, isPagesHost } from "@/lib/publish/pages";
import { describePage, pagesOrigin, publicUrl, readPublished } from "@/lib/publish/read";
import { eraseUser } from "@/lib/server/account";
import { signIn, world } from "./setup";

const PAGES = "https://pages.example";
const at = <P extends Record<string, string>>(params: P) => ({ params: Promise.resolve(params) });
const request = (method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
  new Request("https://chat.test/api", {
    method,
    headers: { cookie: "elixpo_session=token-u1", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const as = (user: string) => ({ cookie: `elixpo_session=token-${user}` });

async function make(kind: ArtifactRef["kind"] = "html", content = "<h1>first</h1>", userId = "u1") {
  const chat = await createConversation({ userId, title: "Private chat title", model: "balanced" });
  return createArtifact({ userId, conversationId: chat.id, title: "My page", kind, language: null, content });
}
const put = async (id: string, body: object = {}, user = "u1") => publish(request("PUT", body, as(user)), at({ id }));
const slugOf = async (response: Response) => ((await response.json()) as any).published.slug as string;
const visit = (path: string, init: RequestInit = {}) =>
  handlePages(new Request(PAGES + path, { headers: { "user-agent": "Firefox" }, ...init }), world.env as any);

beforeEach(async () => {
  await signIn("u1");
  await signIn("u2");
  world.env.PUBLISHED_ORIGIN = PAGES;
  world.env.MODERATION_SECRET = "operator";
  world.env.ASSETS = { fetch: async (r: Request) => new Response(`/*${new URL(r.url).pathname}*/`) };
});

test("the page around an artifact has no script, and the artifact is sandboxed without network", async () => {
  const slug = await slugOf(await put((await make()).id));
  const outer = await visit(`/${slug}`);
  const outerPolicy = outer.headers.get("content-security-policy") ?? "";
  expect(outerPolicy).toContain("default-src 'none'");
  expect(outerPolicy).toContain("frame-src 'self'");
  expect(outerPolicy).toContain("frame-ancestors 'none'");
  expect(outerPolicy).not.toContain("script-src");
  const html = await outer.text();
  expect(html).not.toContain("first");
  expect(html).toContain(`<iframe title="My page" sandbox="allow-scripts allow-forms" src="/${slug}/run">`);
  expect(html).toContain('property="og:title" content="My page"');

  const inner = await visit(`/${slug}/run`);
  const policy = inner.headers.get("content-security-policy") ?? "";
  expect(policy).toMatch(/^sandbox allow-scripts allow-forms; /);
  expect(policy).not.toContain("allow-same-origin");
  for (const rule of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "frame-ancestors 'self'"]) {
    expect(policy).toContain(rule);
  }
  expect(await inner.text()).toContain("<h1>first</h1>");
  for (const response of [outer, inner]) {
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
    expect(response.headers.has("set-cookie")).toBe(false);
  }
});

test("the artifact opened on its own goes back to the page with the report link", async () => {
  const slug = await slugOf(await put((await make()).id));
  const response = await visit(`/${slug}/run`, { headers: { "sec-fetch-dest": "document" } });
  expect([response.status, response.headers.get("location")]).toEqual([302, `/${slug}`]);
});

test("nothing of the app answers on the pages host", async () => {
  const { id } = await make();
  await put(id);
  for (const path of [
    "/",
    "/api/artifacts",
    `/api/artifacts/${id}`,
    `/${id}`,
    "/chat/new",
    "/api/auth/login",
    "/x/y/z",
  ]) {
    expect((await visit(path)).status, path).toBe(404);
  }
  expect((await visit("/anything", { method: "POST" })).status).toBe(405);
  const on = (url: string) => isPagesHost(new Request(url), world.env as any);
  expect(on(`${PAGES}/x`)).toBe(true);
  expect(on("https://chat.test/x")).toBe(false);
});

test("only a separate https host is accepted for published pages", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const origin = (PUBLISHED_ORIGIN: string, APP_URL = "https://chat.elixpo.com") =>
    pagesOrigin({ PUBLISHED_ORIGIN, APP_URL });
  for (const bad of [
    "https://chat.elixpo.com",
    "https://chat.elixpo.com:8443",
    "https://elixpo.com",
    "https://pages.chat.elixpo.com",
    "http://pages.example",
    "javascript:alert(1)",
    "pages",
  ]) {
    expect(origin(bad), bad).toBeNull();
  }
  expect(origin("https://pages.example/ignored")).toBe("https://pages.example");
  expect(publicUrl({ APP_URL: "https://chat.test" }, "html", "s")).toBe("https://chat.test/p/s");
  expect(publicUrl({ APP_URL: "https://chat.test", PUBLISHED_ORIGIN: PAGES }, "markdown", "s")).toBe(
    "https://chat.test/p/s",
  );
});

test("text pages are sent to the reading page of the app", async () => {
  const slug = await slugOf(await put((await make("markdown", "# Hi")).id));
  for (const path of [`/${slug}`, `/${slug}/run`]) {
    const response = await visit(path);
    expect([response.status, response.headers.get("location")]).toEqual([302, `https://chat.test/p/${slug}`]);
  }
});

test("a private artifact and private versions can never be read through a public address", async () => {
  const secret = await make("html", "secret");
  const { id } = await make("html", "one");
  const slug = await slugOf(await put(id));
  await updateArtifact("u1", id, { content: "two, not public yet" });
  const db = world.env.DB as D1Database;
  for (const guess of [secret.id, secret.id.slice(0, 16), id, "", "%", "________________", `${slug}'`, `${slug} `]) {
    expect(await readPublished(db, guess), guess).toBeNull();
  }
  expect((await readPublished(db, slug))?.content).toBe("one");
  expect(await (await visit(`/${slug}/run`)).text()).not.toContain("not public yet");
  // The visitor's data holds nothing about the owner or the chat.
  const visible = JSON.stringify(await readPublished(db, slug));
  for (const hidden of ["u1", id, "Private chat title"]) expect(visible).not.toContain(hidden);
});

test("an update moves the same address, and unpublishing stops it at once", async () => {
  const { id } = await make("html", "one");
  const slug = await slugOf(await put(id));
  await updateArtifact("u1", id, { content: "two" });
  expect(await slugOf(await put(id, { indexed: true }))).toBe(slug);
  expect(await (await visit(`/${slug}/run`)).text()).toContain("one");
  expect(await slugOf(await put(id, { version: 2 }))).toBe(slug);
  expect(await (await visit(`/${slug}/run`)).text()).toContain("two");
  expect((await visit(`/${slug}`)).headers.get("x-robots-tag")).toBe("all");
  expect((await put(id, { version: 9 })).status).toBe(404);
  expect((await put(id, { version: "2" })).status).toBe(400);

  expect((await unpublish(request("DELETE"), at({ id }))).status).toBe(204);
  expect((await visit(`/${slug}`)).status).toBe(404);
  expect((await visit(`/${slug}/run`)).status).toBe(404);
  expect(await readPublished(world.env.DB, slug)).toBeNull();
  // A new address, so old links stay dead. Being listed must be chosen again.
  const again = (await (await put(id)).json()) as any;
  expect(again.published.slug).not.toBe(slug);
  expect(again.published.indexed).toBe(false);
});

test("another user cannot publish, see, change, compare or restore", async () => {
  const { id } = await make("html", "one");
  await updateArtifact("u1", id, { content: "two" });
  const slug = await slugOf(await put(id, { version: 1 }));
  const other = as("u2");
  expect((await put(id, {}, "u2")).status).toBe(404);
  expect((await state(request("GET", undefined, other), at({ id }))).status).toBe(404);
  expect((await versions(request("GET", undefined, other), at({ id }))).status).toBe(404);
  expect((await restore(request("POST", { version: 1 }, other), at({ id }))).status).toBe(404);
  await unpublish(request("DELETE", undefined, other), at({ id }));
  expect((await visit(`/${slug}`)).status).toBe(200);
  expect(await (await list(request("GET", undefined, other), at({}))).json()).toEqual({ published: [] });
  const mine = (await (await list(request(), at({}))).json()) as any;
  expect(mine.published).toMatchObject([{ slug, version: 1, latest: 2, url: `${PAGES}/${slug}` }]);
  expect((await list(request("GET", undefined, { cookie: "" }), at({}))).status).toBe(401);
});

test("an old version comes back as a new one", async () => {
  const { id } = await make("html", "one");
  await updateArtifact("u1", id, { content: "two" });
  expect((await restore(request("POST", { version: 1 }), at({ id }))).status).toBe(200);
  expect(await getArtifact("u1", id)).toMatchObject({ version: 3, content: "one" });
  const listed = (await (await versions(request(), at({ id }))).json()) as any;
  expect(listed.versions.map((v: any) => v.version)).toEqual([3, 2, 1]);
  expect((await restore(request("POST", { version: 7 }), at({ id }))).status).toBe(404);
});

test("views are counted once per page load, and robots are not counted", async () => {
  const slug = await slugOf(await put((await make()).id));
  await visit(`/${slug}`);
  await visit(`/${slug}/run`);
  await visit(`/${slug}`, { headers: { "user-agent": "Googlebot/2.1" } });
  await visit(`/${slug}`, { method: "HEAD" });
  expect(world.sql.prepare("SELECT views FROM published").get()).toEqual({ views: 1 });
});

test("a visitor makes a copy that is theirs", async () => {
  const { id } = await make("html", "one");
  const slug = await slugOf(await put(id));
  expect((await copy(request("POST", undefined, { cookie: "" }), at({ slug }))).status).toBe(401);
  const response = await copy(request("POST", undefined, as("u2")), at({ slug }));
  const { chat_id } = (await response.json()) as any;
  const mine = world.sql.prepare("SELECT id, user_id FROM artifacts WHERE conversation_id = ?").get(chat_id) as any;
  expect(mine.user_id).toBe("u2");
  await updateArtifact("u2", mine.id, { content: "changed" });
  expect((await getArtifact("u1", id)).content).toBe("one");
  await unpublish(request("DELETE"), at({ id }));
  expect((await copy(request("POST", undefined, as("u2")), at({ slug }))).status).toBe(404);
});

test("reports are checked, limited and store nothing about the visitor", async () => {
  const slug = await slugOf(await put((await make()).id));
  const send = (body: unknown, ip = "1.2.3.4", headers = {}) =>
    report(request("POST", body, { cookie: "", "cf-connecting-ip": ip, ...headers }), at({ slug }));
  expect((await send({ reason: "nonsense" })).status).toBe(400);
  expect((await send({ reason: "toString" })).status).toBe(400);
  expect((await send({ reason: "other" }, "1.2.3.4", { origin: "https://evil.example" })).status).toBe(403);
  expect((await send({ reason: "other", note: "Looks <b>odd</b>" })).status).toBe(204);
  await send({ reason: "other" });
  await send({ reason: "other" });
  expect((await send({ reason: "other" })).status).toBe(429);
  expect((await send({ reason: "other" }, "5.6.7.8")).status).toBe(204);
  expect(JSON.stringify(world.sql.prepare("SELECT * FROM publish_reports").all())).not.toMatch(/1\.2\.3\.4|u1/);
  const missing = await report(request("POST", { reason: "other" }), at({ slug: "x".repeat(16) }));
  expect(missing.status).toBe(404);
});

test("an operator takes a page down with the secret, and the owner cannot bring it back", async () => {
  const { id } = await make();
  const slug = await slugOf(await put(id));
  await report(request("POST", { reason: "deceptive" }), at({ slug }));
  const operator = { authorization: "Bearer operator" };
  const decide = (body: unknown, headers: Record<string, string> = operator) =>
    moderate(request("POST", body, headers), at({ slug }));
  const down = { action: "take_down", reason: "It asked for passwords." };
  for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: "operator" }]) {
    expect((await decide(down, headers as any)).status).toBe(401);
    expect((await reports(request("GET", undefined, headers as any), at({}))).status).toBe(401);
  }
  const open = (await (await reports(request("GET", undefined, operator), at({}))).json()) as any;
  expect(open.reports).toMatchObject([{ slug, reason: "deceptive", state: "public" }]);
  expect((await decide({ action: "delete" })).status).toBe(400);
  expect((await decide({ action: "take_down" })).status).toBe(400);
  expect(await (await decide(down)).json()).toEqual({ reportsClosed: 1 });
  expect((await visit(`/${slug}`)).status).toBe(404);
  expect((await visit(`/${slug}/run`)).status).toBe(404);
  await unpublish(request("DELETE"), at({ id }));
  expect((await put(id)).status).toBe(403);
  const mine = (await (await state(request(), at({ id }))).json()) as any;
  expect(mine.published.takenDownFor).toBe("It asked for passwords.");
  await decide({ action: "restore" });
  expect((await visit(`/${slug}`)).status).toBe(200);
  world.env.MODERATION_SECRET = undefined;
  expect((await decide(down, { authorization: "Bearer undefined" })).status).toBe(401);
});

test("hostile titles and sources stay text", async () => {
  const bad = `"><script>alert(1)</script>`;
  const { id } = await make("react", `// </script><script>alert(2)</script>`);
  world.sql.prepare("UPDATE artifacts SET title = ? WHERE id = ?").run(bad, id);
  const slug = await slugOf(await put(id));
  expect(await (await visit(`/${slug}`)).text()).not.toContain("<script");
  const inner = await (await visit(`/${slug}/run`)).text();
  expect(inner).toContain("/*/frame/react.js*/");
  expect(inner).not.toContain("alert(2)</script>");
  expect(frameDocument("mermaid", "A-->B</script>", "")).not.toContain("B</script>");
  expect(frameDocument("html", "x").indexOf(POLICY)).toBeLessThan(200);
});

test("a link preview describes a document in plain words", () => {
  const content = "# Title\n\n| a | b |\n|---|---|\n\nWater the **beds** with [a hose](https://x.example).\n";
  expect(describePage({ kind: "markdown", content, language: null })).toBe("Water the beds with a hose.");
  expect(describePage({ kind: "markdown", content: "word ".repeat(100), language: null }).length).toBeLessThan(201);
});

test("deleting the account or the chat ends the public address", async () => {
  const first = await make();
  const slug = await slugOf(await put(first.id));
  world.sql.prepare("DELETE FROM conversations").run();
  expect((await visit(`/${slug}`)).status).toBe(404);
  const second = await slugOf(await put((await make()).id));
  await eraseUser("u1").catch(() => {});
  expect((await visit(`/${second}`)).status).toBe(404);
  expect(world.sql.prepare("SELECT count(*) AS n FROM published").get()).toEqual({ n: 0 });
});

test("nothing in a temporary chat can be published, and it goes with the chat", async () => {
  const chat = await createConversation({ userId: "u1", title: "Brief", model: "balanced", temporary: true });
  const input = { userId: "u1", conversationId: chat.id, title: "Note", kind: "html" as const, content: "x" };
  const { id } = await createArtifact(input);
  expect((await put(id)).status).toBe(400);
  await removeChat("u1", chat.id);
  for (const table of ["artifacts", "artifact_versions", "published"]) {
    expect(world.sql.prepare(`SELECT count(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
  }
});

test("a branch copies the versions it had, is not public, and is separate from the published one", async () => {
  const artifact = await make("html", "one");
  const chatId = (
    world.sql.prepare("SELECT conversation_id AS id FROM artifacts WHERE id = ?").get(artifact.id) as { id: string }
  ).id;
  const messageId = await saveMessage({
    conversationId: chatId,
    role: "assistant",
    content: "",
    parts: [{ type: "artifact", artifact }],
  });
  const slug = await slugOf(await put(artifact.id));
  await updateArtifact("u1", artifact.id, { content: "two" });
  const branch = await branchChat("u1", chatId, messageId);
  const copied = world.sql.prepare("SELECT id FROM artifacts WHERE conversation_id = ?").get(branch.id) as {
    id: string;
  };
  expect(await (await state(request(), at({ id: copied.id }))).json()).toEqual({ published: null });
  expect(await getArtifact("u1", copied.id)).toMatchObject({ version: 1, content: "one" });
  await updateArtifact("u1", copied.id, { content: "branch only" });
  expect(await slugOf(await put(copied.id))).not.toBe(slug);
  expect(await (await visit(`/${slug}/run`)).text()).not.toContain("branch only");
  await removeChat("u1", chatId);
  expect((await visit(`/${slug}`)).status).toBe(404);
  expect(await getArtifact("u1", copied.id)).toMatchObject({ version: 2 });
});

test("a picture opens for visitors only while a published document shows it", async () => {
  const add = (id: string, origin: string) =>
    world.sql
      .prepare(
        `INSERT INTO assets (id, user_id, kind, origin, name, mime, size, storage_key, created_at)
         VALUES (?, 'u1', 'image', ?, 'a.png', 'image/png', 1, 'k', 0)`,
      )
      .run(id, origin);
  add("shown", "generated");
  add("other", "generated");
  add("uploaded", "upload");
  const open = async (id: string) =>
    ((await (await readFile(new Request("https://chat.test/x"), at({ id }))).json()) as any).error.message;
  const hidden = "That file does not exist.";
  const { id } = await make("markdown", "![a](/api/assets/shown) ![b](/api/assets/uploaded)");
  expect(await open("shown")).toBe(hidden);
  await put(id);
  // Storage is not set up here, so getting past the access check ends in another error.
  expect(await open("shown")).not.toBe(hidden);
  expect(await open("other")).toBe(hidden);
  expect(await open("uploaded")).toBe(hidden);
  await unpublish(request("DELETE"), at({ id }));
  expect(await open("shown")).toBe(hidden);
});
