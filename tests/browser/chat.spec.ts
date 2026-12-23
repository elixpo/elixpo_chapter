import { expect, send, shot, test } from "./helpers";

test("a chat answers, keeps its address and can be reopened @phone", async ({ page }) => {
  await page.goto("/chat/new");
  await send(page, "search the news");
  await expect(page).toHaveURL(/\/chat\/(?!new)/);
  await expect(page.locator(".steps").first()).toBeVisible();
  await page.reload();
  await expect(page.getByText("search the news", { exact: true }).first()).toBeVisible();
  await shot(page, "chat");
});

test("an app opens beside the chat and runs", async ({ page }) => {
  await page.goto("/chat/new");
  await send(page, "build an app");
  const frame = page.frameLocator('iframe[title="Click counter"]');
  await frame.getByRole("button").click();
  await expect(frame.getByRole("button")).toHaveText("Clicked 1 times");
});

test("a made image is shown and kept in the library", async ({ page }) => {
  await page.goto("/chat/new");
  await send(page, "draw a sun");
  const image = page.locator('img[src*="/api/assets/"]').first();
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await page.goto("/library");
  await expect(page.locator('img[src*="/api/assets/"]').first()).toBeVisible();
});

test("a shared chat opens without a session", async ({ page, browser }) => {
  await page.goto("/chat/new");
  await send(page, "hello there");
  await expect(page).toHaveURL(/\/chat\/(?!new)/);
  const id = page.url().split("/").at(-1);
  const shared = await page.request.post(`/api/chats/${id}/share`);
  expect(shared.ok()).toBe(true);
  const { slug } = await shared.json();
  const visitor = await browser.newPage();
  await visitor.goto(`${new URL(page.url()).origin}/share/${slug}`);
  await expect(visitor.getByText("hello there").first()).toBeVisible();
  await visitor.close();
});
