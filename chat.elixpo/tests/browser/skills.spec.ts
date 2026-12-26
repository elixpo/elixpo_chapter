import type { Page } from "@playwright/test";
import { accessible, expect, noSidewaysScroll, send, shot, test } from "./helpers";

const dark = (page: Page) => page.addInitScript(() => localStorage.setItem("theme", "dark"));

test("a skill is written, switched on and used in a chat @phone", async ({ page }, info) => {
  const name = `tidy-notes-${info.project.name}`;
  await page.goto("/skills");
  await expect(page.getByRole("heading", { name: "From Elixpo" })).toBeVisible();
  await noSidewaysScroll(page);
  await accessible(page);
  await shot(page, "skills");

  await page.getByRole("button", { name: "Add a skill" }).click();
  await shot(page, "skills-add");
  await page.getByRole("menuitem", { name: "Write one" }).click();
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("When to use it").fill("Tidies rough notes. Use when I paste notes.");
  await page.getByLabel("Instructions").fill("1. Group by subject.\n2. Keep my words.");
  await shot(page, "skills-editor");
  await page.getByRole("button", { name: "Save and switch on" }).click();
  await expect(page.getByRole("checkbox", { name: "Use in every chat" })).toBeChecked();
  await accessible(page);
  await shot(page, "skills-details");
  await page.getByRole("button", { name: "Close" }).click();

  await page.goto("/chat/new");
  const box = page.getByRole("textbox", { name: "Message" });
  await box.fill("/tidy");
  await expect(page.getByRole("option", { name: /Tidy notes/ }).first()).toBeVisible();
  await shot(page, "skills-slash");
  await box.fill(`/${name}`);
  await page.keyboard.press("Enter");
  await expect(page.getByTitle("Remove")).toContainText("Tidy notes");
  await send(page, "hello there");
  await expect(page.locator(".skill-used").first()).toContainText("Tidy notes");
  await shot(page, "skills-used");
});

test("a skill is read before it is switched on @phone", async ({ page }, info) => {
  await dark(page);
  await page.goto("/skills");
  await page.locator('input[type="file"]').setInputFiles({
    name: "SKILL.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(
      `---\nname: from-a-friend-${info.project.name}\ndescription: Checks a text for tone.\n---\n\n# Tone\n\nRead it aloud.`,
    ),
  });
  await expect(page.getByText("Read it before you switch it on.")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Use in every chat" })).not.toBeChecked();
  await accessible(page);
  await shot(page, "skills-uploaded-dark");
  await page.getByRole("button", { name: "Close" }).click();
  await shot(page, "skills-dark");
});

test("the agent loads a skill by itself, and asks before it saves one", async ({ page }) => {
  await page.goto("/skills");
  await page.getByRole("checkbox", { name: "Use Meeting notes in every chat" }).check();
  await page.goto("/chat/new");
  await send(page, "write the minutes");
  await expect(page.locator(".skill-used")).toContainText("Meeting notes");
  await page.goto("/chat/new");
  await send(page, "make a newskill");
  await expect(page.getByRole("alertdialog", { name: /Save this skill/ })).toBeVisible();
  await shot(page, "skills-ask");
  await page.getByRole("button", { name: "Save skill" }).click();
  await expect(page.getByText("The skill step is finished.")).toBeVisible();
  await page.goto("/skills");
  await expect(page.getByRole("heading", { name: "Friday update" })).toBeVisible();
});
