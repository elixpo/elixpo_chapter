import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import { STATE } from "./env.mjs";
import { accessible, expect, noSidewaysScroll, send, shot, test } from "./helpers";

/** The test account is free, with one report a day, so each test gets a new day. */
test.beforeEach(() => {
  for (const file of readdirSync(STATE, { recursive: true, encoding: "utf8" })) {
    if (!/D1DatabaseObject\/[0-9a-f]{64}\.sqlite$/.test(file)) continue;
    const db = new DatabaseSync(join(STATE, file));
    db.exec("PRAGMA busy_timeout = 5000; UPDATE research_runs SET day = '2000-01-01' WHERE day IS NOT NULL");
    db.close();
  }
});

const dark = (page: Page) => page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));

async function plan(page: Page) {
  await page.goto("/chat/new");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("menuitemradio", { name: /Research/ }).click();
  await send(page, "What is new in ocean exploration?");
  const card = page.locator(".plan-card");
  await expect(card.getByRole("button", { name: "Start" })).toBeVisible();
  return card;
}

test("a plan is edited, started and becomes a checked report @phone", async ({ page }) => {
  const card = await plan(page);
  await shot(page, "research-plan");
  await accessible(page);
  await noSidewaysScroll(page);
  await card.getByRole("button", { name: "Edit" }).click();
  await card.getByRole("textbox", { name: "Question 2" }).fill("How deep do the sensors sit?");
  await shot(page, "research-edit");
  await card.getByRole("button", { name: "Start" }).click();
  await expect(page.getByText("Researching", { exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: /pages? read, \d+ credits/ })).toBeVisible();
  await shot(page, "research-live");
  // The report opens by itself: beside the chat, or over it on a phone.
  await expect(page.getByRole("heading", { name: "Sources" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/The report is ready, with \d+ sources/)).toBeAttached();
  await expect(card).toContainText("How deep do the sensors sit?");
  await expect(card).toHaveAttribute("data-state", "started");
  await page.reload();
  await expect(card).toHaveAttribute("data-state", "started");
  await page.locator(".research-steps summary").click();
  await shot(page, "research-done");
  await page.getByRole("button", { name: /Ocean exploration in 2026/ }).click();
  await expect(page.getByRole("heading", { name: "Sources" })).toBeVisible();
  await expect(page.getByText(/cited claims checked/).last()).toBeVisible();
  await shot(page, "research-report");
  await accessible(page);
  await noSidewaysScroll(page);
  await dark(page);
  await shot(page, "research-report-dark");
});

test("a run can be stopped, and the day's report is then used @phone", async ({ page }) => {
  const card = await plan(page);
  await dark(page);
  await shot(page, "research-plan-dark");
  await card.getByRole("button", { name: "Start" }).click();
  await expect(page.getByText("Researching", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await expect(card).toHaveAttribute("data-state", "started");
  await expect(page.getByText(/The report is ready/)).toHaveCount(0);
  await shot(page, "research-stopped-dark");
});

test("a plan can be cancelled", async ({ page }) => {
  const card = await plan(page);
  await card.getByRole("button", { name: "Cancel" }).click();
  await expect(card).toHaveAttribute("data-state", "cancelled");
  await expect(card.getByRole("button")).toHaveCount(0);
  await page.reload();
  await expect(card).toHaveAttribute("data-state", "cancelled");
  await shot(page, "research-cancelled");
});

test("a run goes on through a reload and can still be stopped", async ({ page }) => {
  const card = await plan(page);
  await card.getByRole("button", { name: "Edit" }).click();
  await card.getByRole("textbox", { name: "Question 1" }).fill("Which reefs were mapped slowly?");
  await card.getByRole("textbox", { name: "Question 2" }).fill("Which sensors sink slowly?");
  await card.getByRole("button", { name: "Start" }).click();
  await expect(page.getByRole("status").filter({ hasText: /credits/ })).toBeVisible();
  await page.reload();
  await expect(page.getByText("Researching", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByText("Stopped", { exact: true }).last()).toBeVisible();
  await expect(card).toHaveAttribute("data-state", "started");
});

test("a task can write a research report @phone", async ({ page }) => {
  for (const task of (await (await page.request.get("/api/tasks")).json()).tasks) {
    await page.request.delete(`/api/tasks/${task.id}`);
  }
  await page.goto("/tasks");
  await page.getByRole("button", { name: "New task" }).click();
  const form = page.getByRole("dialog", { name: "New task" });
  await form.getByRole("textbox", { name: "Name" }).fill("Ocean report");
  await form.getByRole("textbox", { name: "What to do" }).fill("What is new in ocean exploration?");
  await form.getByRole("checkbox", { name: /Write a research report/ }).check();
  await form.getByRole("checkbox", { name: /Write a research report/ }).scrollIntoViewIfNeeded();
  await shot(page, "research-task");
  await form.getByRole("button", { name: "Schedule" }).click();
  await page.getByRole("button", { name: "Run now" }).click();
  await page.getByRole("link", { name: /Watch it|Last result/ }).click();
  await expect(page.locator(".plan-card")).toHaveAttribute("data-state", "started");
  await expect(page.getByText(/The report is ready, with \d+ sources/)).toBeAttached({ timeout: 30_000 });
  await expect(page.locator(".plan-card").getByRole("button")).toHaveCount(0);
});
