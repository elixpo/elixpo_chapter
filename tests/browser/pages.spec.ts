import { accessible, expect, noSidewaysScroll, shot, test } from "./helpers";

const PAGES = [
  "/",
  "/features",
  "/pricing",
  "/models",
  "/apps",
  "/discover",
  "/help",
  "/news",
  "/podcast",
  "/privacy",
  "/chat/new",
  "/studio",
  "/library",
  "/library/published",
  "/projects",
  "/code",
  "/skills",
  "/tasks",
  "/settings",
  "/not-a-page",
];

for (const path of PAGES) {
  test(`${path} opens, fits and is accessible @phone`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(path, { waitUntil: "domcontentloaded" });
    await expect(page.locator("h1").first()).toBeVisible();
    await page.waitForTimeout(500);
    await noSidewaysScroll(page);
    await accessible(page);
    await shot(page, path.replaceAll("/", "_"));
    expect(errors).toEqual([]);
  });
}

for (const path of ["/", "/privacy", "/chat/new", "/tasks", "/not-a-page"]) {
  test(`${path} is readable in the dark theme @phone`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("theme", "dark"));
    await page.goto(path, { waitUntil: "domcontentloaded" });
    await expect(page.locator("h1").first()).toBeVisible();
    await page.waitForTimeout(500);
    await accessible(page);
    await shot(page, `dark${path.replaceAll("/", "_")}`);
  });
}
