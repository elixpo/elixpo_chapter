import { readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { STATE } from "./env.mjs";
import { accessible, expect, noSidewaysScroll, type Page, shot, test } from "./helpers";

const dark = (page: Page, on: boolean) =>
  page.evaluate(
    (theme) => {
      document.documentElement.dataset.theme = theme;
    },
    on ? "dark" : "light",
  );
const start = async (page: Page, text: string) => {
  await page.goto("/code");
  await expect(page.locator(".side-credits")).toBeAttached();
  await page.getByRole("textbox", { name: "Repository" }).fill("elixpo/demo");
  await page.getByRole("textbox", { name: "What should Crumb do?" }).fill(text);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/code\/.+/);
};
/** The free plan keeps three sessions, and each project of the tests shares one account. */
const clear = async (page: Page) => {
  const { sessions } = await (await page.request.get("/api/code")).json();
  for (const { id } of sessions) await page.request.delete(`/api/code/${id}`);
};
/** These tests use more than a free day has. */
const addCredits = () => {
  const folder = `${STATE}/v3/d1/miniflare-D1DatabaseObject`;
  const [file] = readdirSync(folder).filter((name) => /^[0-9a-f]{64}\.sqlite$/.test(name));
  const db = new DatabaseSync(`${folder}/${file}`);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("INSERT OR IGNORE INTO credit_purchases SELECT 'browser', id, 1000, 'usd', 0, 0 FROM users");
  db.close();
};
test.beforeEach(async ({ page }) => {
  await clear(page);
  addCredits();
});

test("a repository is changed, read and followed up @phone", async ({ page, isMobile }) => {
  await page.goto("/code");
  await expect(page.getByRole("button", { name: "Find and fix a bug" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Use a private one" })).toBeVisible();
  await noSidewaysScroll(page);
  await accessible(page);
  await shot(page, "code-empty");

  await start(page, "Greet people by name");
  await expect(page.locator(".code-status")).toHaveText(/Starting|Working/);
  await expect(page.locator(".code-status")).toHaveText(/Ready/, { timeout: 30_000 });
  await expect(page.getByText("The project now greets people by name.")).toBeVisible();
  if (isMobile) {
    await expect(page.getByRole("region", { name: "Changes", exact: true })).toBeHidden();
    await shot(page, "code-session");
    await page.getByRole("button", { name: "Changes, 3" }).click();
  }
  const panel = page.getByRole("region", { name: "Changes", exact: true });
  await expect(panel.getByRole("heading")).toHaveText("3 changed files");
  await expect(panel.getByText("# Demo greeter")).toBeVisible();
  // What the repository holds is shown as text.
  await expect(panel.getByText("<script>alert(1)</script>")).toBeVisible();
  await noSidewaysScroll(page);
  await accessible(page);
  await shot(page, "code-changes");
  await dark(page, true);
  await accessible(page);
  await shot(page, "code-changes-dark");
  await dark(page, false);
  if (isMobile) await panel.getByRole("button", { name: "Close" }).click();

  await page.getByRole("textbox", { name: "Next request" }).fill("Add a test");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Picking up where we left off.")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(".code-status")).toHaveText(/Ready/, { timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Changes, 4" })).toBeVisible();

  await page.getByRole("button", { name: "Session options" }).click();
  await page.getByRole("menuitem", { name: "Continue in your terminal" }).click();
  await expect(page.getByRole("dialog").getByText(/git apply/)).toBeVisible();
  await accessible(page);
  await shot(page, "code-terminal");
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();

  await page.goto("/code");
  await expect(page.getByRole("link", { name: /Greet people by name/ })).toBeVisible();
  await noSidewaysScroll(page);
  await shot(page, "code-list");
});

test("a running session survives a reload and can be stopped @phone", async ({ page }) => {
  await start(page, "Do a slow job");
  await expect(page.locator(".steps").first()).toBeVisible({ timeout: 30_000 });
  await shot(page, "code-working");
  await page.reload();
  await expect(page.locator(".steps").first()).toBeVisible();
  await expect(page.locator(".code-status")).toHaveText(/Working/);
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(page.locator(".code-status")).toHaveText(/Ready/, { timeout: 30_000 });
  // The step that was running may say so too.
  await expect(page.locator("p.meta", { hasText: /^Stopped$/ })).toBeVisible();
});

test("a pull request is made after the person agrees", async ({ page }) => {
  await start(page, "Greet people by name");
  await page.getByRole("button", { name: "Create pull request" }).click({ timeout: 30_000 });
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Token").fill("github_pat_11GOODGOODGOODGOODGOOD");
  await shot(page, "code-connect");
  await dialog.getByRole("button", { name: "Connect", exact: true }).click();
  await dialog.getByLabel("Title").fill("Greet people");
  await expect(dialog.getByLabel("Description")).toHaveValue(/greets people by name/);
  await accessible(page);
  await shot(page, "code-pull");
  await dialog.getByRole("button", { name: "Create pull request" }).click();
  await expect(page.getByRole("link", { name: "Open pull request" })).toHaveAttribute(
    "href",
    /^https:\/\/github\.com\/elixpo\/demo\/pull\/\d+$/,
  );
  await page.goto("/code");
  await expect(page.getByText("Pull request open")).toBeVisible();
  await page.getByRole("button", { name: "Your repositories: none" }).click();
  await expect(page.getByRole("menuitemradio", { name: /elixpo\/secret/ })).toBeVisible();
  await shot(page, "code-repos");
  await page.request.delete("/api/code/github");
});

test("a session is deleted after a question", async ({ page }) => {
  await start(page, "Explain this");
  await expect(page.locator(".code-status")).toHaveText(/Ready/, { timeout: 30_000 });
  await page.getByRole("button", { name: "Session options" }).click();
  await page.getByRole("menuitem", { name: "Delete session" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(page).toHaveURL(/\/code$/);
  await expect(page.getByRole("heading", { name: "Sessions" })).toBeHidden();
});
