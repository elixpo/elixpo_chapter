import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Page } from "@playwright/test";
import { handlePages } from "../../src/lib/publish/pages";
import { MOCK_PORT, PORT } from "./env.mjs";
import { accessible, expect, noSidewaysScroll, send, shot, test } from "./helpers";

// A test that stopped halfway must not leave a public page behind for the next one.
test.beforeEach(async ({ request, baseURL }) => {
  const { published } = await (await request.get("/api/published")).json();
  for (const { artifactId } of published) {
    const response = await request.delete(`/api/artifacts/${artifactId}/publish`, {
      headers: { Origin: baseURL as string },
    });
    expect(response.ok()).toBe(true);
  }
});

const dark = (page: Page) => page.addInitScript(() => localStorage.setItem("theme", "dark"));

async function ask(page: Page, text: string, title: string) {
  await page.goto("/chat/new");
  await send(page, text);
  const panel = page.getByRole("region", { name: title });
  const card = page.getByRole("button", { name: new RegExp(title) }).first();
  await expect(panel.or(card).first()).toBeVisible();
  await page.waitForTimeout(300);
  if (!(await panel.isVisible())) await card.click();
  await expect(panel).toBeVisible();
  return panel;
}

async function publish(page: Page) {
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Publish", exact: true }).click();
  const url = await dialog.getByLabel("Public address").inputValue();
  // Never follow a link to the real site.
  expect(url).toContain(`http://localhost:${PORT}/p/`);
  return url;
}

test("a document is published, updated, copied, reported and unpublished @phone", async ({ page, browser }) => {
  const panel = await ask(page, "write the garden handbook", "Garden handbook");
  const url = await publish(page);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Showing version 1, the latest")).toBeVisible();
  await accessible(page);
  await shot(page, "publish-done");
  await dialog.getByRole("button", { name: "Done" }).click();

  // Version 2 stays private until the page is updated.
  await panel.getByRole("button", { name: "Edit" }).click();
  const text = panel.getByRole("textbox", { name: "Artifact content" });
  await text.fill(
    (await text.inputValue()).replace("twice a week", "every morning").replace("| Hose | Back wall |\n", ""),
  );
  await panel.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved as version 2")).toBeVisible();

  const visitor = await (await browser.newContext({ viewport: page.viewportSize() })).newPage();
  const response = await visitor.goto(url);
  expect(response?.headers()["content-security-policy"]).toContain("frame-src 'self'");
  await expect(visitor.getByRole("heading", { level: 1, name: "Garden handbook" })).toHaveCount(1);
  await expect(visitor.getByText("twice a week")).toBeVisible();
  await expect(visitor.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  await expect(visitor.locator('meta[property="og:title"]')).toHaveAttribute("content", "Garden handbook");
  await noSidewaysScroll(visitor);
  await accessible(visitor);
  await shot(visitor, "published-document");

  await panel.getByRole("button", { name: "More" }).click();
  await shot(page, "artifact-more");
  await page.getByRole("menuitem", { name: "Compare versions" }).click();
  await expect(page.locator(".diff mark").first()).toBeVisible();
  await accessible(page);
  await shot(page, "versions");
  await page.getByRole("button", { name: "Restore version 1" }).click();
  await expect(page.getByText("Version 1 is back, as version 3")).toBeVisible();

  await page.goto("/library");
  await shot(page, "library");
  await page.getByRole("link", { name: "Published pages" }).click();
  await expect(page.getByText("version 1 of 3")).toBeVisible();
  await noSidewaysScroll(page);
  await accessible(page);
  await shot(page, "published-list");
  await page.getByRole("button", { name: "Update to version 3" }).click();
  await expect(page.getByRole("button", { name: "Update to version 3" })).toHaveCount(0);

  await visitor.getByRole("link", { name: "Report" }).click();
  await visitor.getByRole("radio", { name: "Something else" }).check();
  await accessible(visitor);
  await shot(visitor, "report");
  await visitor.getByRole("button", { name: "Send report" }).click();
  await expect(visitor.getByRole("heading", { name: "Thank you" })).toBeVisible();
  await shot(visitor, "report-sent");

  await visitor.goto(url);
  await visitor.getByRole("button", { name: "Make your own copy" }).click();
  await expect(visitor).toHaveURL(/\/chat\/(?!new)/);
  await expect(visitor.getByText("Here is your own copy.")).toBeVisible();

  await page.getByRole("button", { name: "Unpublish" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Unpublish" }).click();
  await expect(page.getByText("Nothing of yours is public.")).toBeVisible();
  await shot(page, "published-empty");
  expect((await visitor.goto(url))?.status()).toBe(404);
  await shot(visitor, "published-gone");
});

test("a component runs in the sandbox, and its public page is the same @phone", async ({ page }) => {
  await dark(page);
  const panel = await ask(page, "build the component", "Tip helper");
  const app = panel.frameLocator("iframe");
  await expect(app.getByText("A tip of 15% is 6.00")).toBeVisible();
  await app.getByLabel("Bill").fill("200");
  await expect(app.getByText("A tip of 15% is 30.00")).toBeVisible();
  await shot(page, "component-dark");
  const url = await publish(page);
  await shot(page, "publish-done-dark");
  await page.goto(url);
  await expect(page.frameLocator("iframe").getByText("A tip of 15% is 6.00")).toBeVisible();
  await noSidewaysScroll(page);
  await shot(page, "published-component-dark");

  await page.goto("/library/published");
  await page.getByRole("button", { name: "Unpublish" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Unpublish" }).click();
  await expect(page.getByText("Nothing of yours is public.")).toBeVisible();
});

test("a diagram is drawn @phone", async ({ page }) => {
  const panel = await ask(page, "draft a diagram", "How an order moves");
  await expect(panel.frameLocator("iframe").locator("svg").getByText("In stock?")).toBeVisible();
  await shot(page, "diagram");
});

test("a document prints and downloads as a Word file", async ({ page }) => {
  const panel = await ask(page, "write the garden handbook", "Garden handbook");
  await panel.getByRole("button", { name: "More" }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Word document" }).click();
  expect((await download).suggestedFilename()).toBe("Garden handbook.docx");
  await panel.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: /Print or PDF/ }).click();
  const printed = page.frameLocator("body > iframe");
  await expect(printed.getByRole("heading", { name: "Tools" })).toBeAttached();
});

/** The pages host as the Worker serves it, on another origin than the app. */
test("a hostile page on the pages host reaches nothing", async ({ page }) => {
  const port = MOCK_PORT + 1;
  const origin = `http://127.0.0.1:${port}`;
  const attack = `<h1 id="out">running</h1><form id="f" action="http://localhost:${PORT}/leak"><input name="a"></form><script>
    const tried = [];
    const note = (name, work) => { try { const r = work(); tried.push(name + ":" + (r === undefined ? "none" : r)); } catch (e) { tried.push(name + ":blocked"); } };
    note("cookie", () => { document.cookie = "a=1"; return document.cookie; });
    note("storage", () => localStorage.length);
    note("calls", () => typeof RTCPeerConnection);
    note("parent", () => parent.document.title);
    note("top", () => { top.location = "http://localhost:${PORT}/leak"; return "asked"; });
    new Image().src = "http://localhost:${PORT}/leak";
    fetch("http://localhost:${PORT}/leak").then(() => tried.push("fetch:open"), () => tried.push("fetch:blocked")).then(() => {
      document.getElementById("out").textContent = tried.join(" ");
      document.getElementById("out").onclick = () => { f.submit(); location = "http://localhost:${PORT}/leak"; };
    });
  </script>`;
  const row = {
    slug: "a".repeat(16),
    title: "Hostile",
    kind: "html",
    language: null,
    content: attack,
    indexed: 0,
    updated_at: 0,
  };
  const statement = { bind: () => statement, first: async () => row, run: async () => ({}) };
  const env = {
    DB: { prepare: () => statement } as unknown as D1Database,
    ASSETS: {
      fetch: async (request: Request) => new Response(await readFile(`public${new URL(request.url).pathname}`)),
    },
    PUBLISHED_ORIGIN: origin,
    APP_URL: `http://localhost:${PORT}`,
  };
  const server = createServer(async (incoming, outgoing) => {
    const answer = await handlePages(
      new Request(origin + incoming.url, { headers: incoming.headers as Record<string, string> }),
      env,
    );
    outgoing.writeHead(answer.status, Object.fromEntries(answer.headers));
    outgoing.end(await answer.text());
  }).listen(port, "127.0.0.1");
  try {
    const leaks: string[] = [];
    // Requests the policy stops never leave the browser, so none may finish or reach the network.
    page.on("response", (response) => response.url().includes("/leak") && leaks.push(response.url()));
    await page.goto(`${origin}/${row.slug}`);
    const out = page.frameLocator("iframe").locator("#out");
    await expect(out).toContainText("fetch:blocked");
    await expect(out).toContainText("cookie:blocked storage:blocked calls:undefined parent:blocked");
    await shot(page, "pages-host");
    await out.click();
    await page.waitForTimeout(1000);
    expect(page.url()).toBe(`${origin}/${row.slug}`);
    expect(leaks).toEqual([]);

    Object.assign(row, { kind: "react", content: "export default () => <h1>Hello from React</h1>" });
    await page.goto(`${origin}/${row.slug}`);
    await expect(page.frameLocator("iframe").getByRole("heading", { name: "Hello from React" })).toBeVisible();
    Object.assign(row, { kind: "mermaid", content: "flowchart TD\n A[Start] --> B[End]" });
    await page.goto(`${origin}/${row.slug}`);
    await expect(page.frameLocator("iframe").locator("svg").getByText("Start")).toBeVisible();
  } finally {
    server.close();
  }
});
