import { accessible, expect, noSidewaysScroll, send, shot, test } from "./helpers";

test("a CSV becomes a chart and a cleaned file @phone", async ({ page }) => {
  await page.goto("/chat/new");
  // The page answers only once it has loaded the account.
  await expect(page.locator(".side-credits")).toBeAttached();
  const files = page.locator('input[type="file"]');
  // While the page streams in, the form is there twice for a moment.
  await expect(files).toHaveCount(1);
  await files.setInputFiles({
    name: "sales.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("region,amount\nNorth,120\nSouth,\nEast,80\nWest,200\n"),
  });
  await expect(page.getByRole("button", { name: "Remove sales.csv" })).toBeVisible();
  await send(page, "analyse these sales");
  await expect(page.locator(".media").getByText("sales-clean.csv")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  const chart = page.locator('.media img[src*="/api/assets/"]');
  await expect.poll(() => chart.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await page.locator(".steps summary").last().click();
  await expect(page.getByRole("region", { name: "Output" })).toContainText("Kept 3 of 4 rows");
  await noSidewaysScroll(page);
  await accessible(page);
  await shot(page, "python");
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
  });
  await shot(page, "python-dark");
});
