import type { Page } from "@playwright/test";
import { accessible, expect, noSidewaysScroll, send, shot, test } from "./helpers";

const working = (page: Page) => page.getByRole("button", { name: "Stop" });
const bubble = (page: Page, text: string) => page.locator(".bubble", { hasText: text });
const dark = (page: Page) => page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
const light = (page: Page) => page.evaluate(() => document.documentElement.removeAttribute("data-theme"));
async function started(page: Page) {
  await expect(page).toHaveURL(/\/chat\/(?!new)/);
  await expect(page.locator(".markdown").first()).toBeVisible();
}

test("a turn goes on through a reload, in two tabs and while away @phone", async ({ page, context }) => {
  await page.goto("/chat/new");
  await send(page, "a slow answer please");
  await started(page);
  const second = await context.newPage();
  await Promise.all([page.reload(), second.goto(page.url())]);
  await Promise.all([expect(working(page)).toBeVisible(), expect(working(second)).toBeVisible()]);
  await expect(page.locator(".turn .markdown h2").first()).toBeVisible();
  await shot(page, "live-rejoined");
  await expect(second.locator(".turn .markdown h2").first()).toBeVisible();
  await expect(working(second)).toBeHidden({ timeout: 40_000 });
  await expect(working(page)).toBeHidden();
  // Both show the whole answer, once.
  for (const tab of [page, second]) {
    await expect(tab.locator('article[aria-label="Elixpo"]')).toHaveCount(1);
    await expect(tab.locator(".turn .markdown h2")).toHaveCount(20);
  }
  await second.close();
});

test("stop is a request, and leaving is not", async ({ page }) => {
  await page.goto("/chat/new");
  await send(page, "a slow answer to leave");
  await started(page);
  await page.getByRole("link", { name: "Library" }).click();
  await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
  const row = page.locator(".side-chat").first();
  await expect(row.getByRole("img", { name: "Answering" })).toBeVisible();
  await shot(page, "live-sidebar-running");
  await expect(row.locator(".side-new-answer")).toBeVisible({ timeout: 40_000 });
  await shot(page, "live-sidebar-new");
  await row.getByRole("link").click();
  await expect(page.locator(".turn .markdown h2")).toHaveCount(20);
  await expect(row.locator(".side-new-answer")).toHaveCount(0);

  await send(page, "another slow answer");
  await expect(page.locator('article[aria-label="Elixpo"]').nth(1).locator("h2").first()).toBeVisible();
  await working(page).click();
  await expect(page.getByText("Stopped", { exact: true })).toBeVisible();
  await expect(working(page)).toBeHidden();
});

test("versions and branches @phone", async ({ page }) => {
  await page.goto("/chat/new");
  await send(page, "first wording");
  await started(page);
  await expect(working(page)).toBeHidden();
  await page.getByRole("button", { name: "Edit message" }).click();
  await page.getByRole("textbox", { name: "Edit message" }).fill("second wording");
  await page.getByRole("button", { name: "Send again" }).click();
  await expect(page.getByText("2 / 2")).toBeVisible();
  await expect(working(page)).toBeHidden();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("2 / 2")).toHaveCount(2);
  await shot(page, "versions");
  await page.getByRole("button", { name: "Earlier version" }).first().click();
  await expect(bubble(page, "first wording")).toBeVisible();
  await expect(bubble(page, "second wording")).toHaveCount(0);
  await page.reload();
  await expect(bubble(page, "first wording")).toBeVisible();
  await expect(page.getByText("1 / 2")).toBeVisible();

  const from = page.url();
  await page.getByRole("button", { name: "Branch into a new chat" }).last().click();
  await expect(page.getByText("Branched from")).toBeVisible();
  expect(page.url()).not.toBe(from);
  await expect(bubble(page, "first wording")).toBeVisible();
  await noSidewaysScroll(page);
  await accessible(page);
  await shot(page, "branch");
  await page.locator(".branch-note a").click();
  await expect(page).toHaveURL(from);
});

test("a temporary chat is gone after leaving @phone", async ({ page }) => {
  await page.goto("/chat/new");
  await shot(page, "new-chat");
  const toggle = page.getByRole("button", { name: "Temporary chat" });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await noSidewaysScroll(page);
  await accessible(page);
  await shot(page, "temporary-start");
  await dark(page);
  await shot(page, "temporary-start-dark");
  await light(page);
  await send(page, "a secret plan");
  await expect(page.locator(".markdown").first()).toBeVisible();
  await expect(working(page)).toBeHidden();
  await expect(page).toHaveURL(/\/chat\/new/);
  await shot(page, "temporary-chat");
  const chats = async () => JSON.stringify(await (await page.request.get("/api/chats")).json());
  expect(await chats()).not.toContain("secret plan");
  const gone = page.waitForResponse((r) => r.request().method() === "DELETE" && r.url().includes("/api/chats/"));
  await page.evaluate(() => window.dispatchEvent(new Event("new-chat")));
  expect((await gone).status()).toBe(204);
  await expect(bubble(page, "a secret plan")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Temporary chat" })).toHaveAttribute("aria-pressed", "false");
});

test("tasks are made, run, paused and deleted @phone", async ({ page }) => {
  for (const task of (await (await page.request.get("/api/tasks")).json()).tasks) {
    await page.request.delete(`/api/tasks/${task.id}`);
  }
  await page.goto("/tasks");
  await expect(page.getByText("Nothing is scheduled yet")).toBeVisible();
  await noSidewaysScroll(page);
  await accessible(page);
  await shot(page, "tasks-empty");
  await page.getByRole("button", { name: /Weekly topic watch/ }).click();
  const form = page.getByRole("dialog", { name: "New task" });
  await form.getByRole("button", { name: "Friday" }).click();
  await shot(page, "tasks-form");
  await form.getByRole("button", { name: "Schedule" }).click();
  await expect(page.getByText("Every Monday and Friday at 09:00")).toBeVisible();
  await expect(page.getByText("1 of 1 active on the Free plan")).toBeVisible();

  await page.getByRole("button", { name: "Run now" }).click();
  await expect(page.getByRole("link", { name: /Last result/ })).toBeVisible({ timeout: 20_000 });
  await accessible(page);
  await shot(page, "tasks-list");
  await dark(page);
  await shot(page, "tasks-list-dark");
  await light(page);

  await page.getByRole("button", { name: "New task" }).click();
  const second = page.getByRole("dialog", { name: "New task" });
  await second.getByRole("textbox", { name: "Name" }).fill("One too many");
  await second.getByRole("textbox", { name: "What to do" }).fill("Say hello");
  await second.getByRole("button", { name: "Schedule" }).click();
  await expect(second.getByRole("alert")).toContainText("Free plan has 1 active task");
  await second.getByRole("button", { name: "Cancel" }).click();

  const options = page.locator(".task").getByRole("button", { name: "Options for Weekly topic watch" });
  await options.click();
  await page.getByRole("menuitem", { name: "Pause" }).click();
  await expect(page.locator(".task-tag")).toHaveText("Paused");
  await page.getByRole("link", { name: /Last result/ }).click();
  await expect(page).toHaveURL(/\/chat\//);
  await page.goto("/tasks");
  await options.click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("Nothing is scheduled yet")).toBeVisible();
});

test("a task is scheduled from a chat after asking, also after a reload @phone", async ({ page }) => {
  for (const task of (await (await page.request.get("/api/tasks")).json()).tasks) {
    await page.request.delete(`/api/tasks/${task.id}`);
  }
  await page.goto("/chat/new");
  await send(page, "schedule the news for me");
  await expect(page.getByRole("alertdialog", { name: /Schedule/ })).toBeVisible();
  await expect(page).toHaveURL(/\/chat\/(?!new)/);
  await page.reload();
  const question = page.getByRole("alertdialog", { name: /Schedule/ });
  await expect(question).toBeVisible();
  await shot(page, "tasks-ask");
  await question.getByRole("button", { name: "Schedule" }).click();
  await expect(page.getByText("Your task is on the Tasks page.")).toBeVisible();
  await page.goto("/tasks");
  await expect(page.locator(".task h2")).toHaveText("Morning news");
});
