import type { Page } from "@playwright/test";
import { docx, handbook, pdf, xlsx } from "../files.mjs";
import { accessible, expect, noSidewaysScroll, send, shot, test } from "./helpers";

const FACT = "The standby motor starts 12 seconds after the mains breaks.";
async function attach(page: Page, name: string, bytes: Uint8Array) {
  const input = page.getByRole("main").locator('.composer input[type="file"]');
  // A file chosen before the page has started would be missed.
  await expect.poll(() => input.evaluate((el) => Object.keys(el).some((key) => key.startsWith("__react")))).toBe(true);
  await input.setInputFiles({ name, mimeType: "", buffer: Buffer.from(bytes) });
}

test("a 200 page PDF is attached, asked about, and opened at the cited page @phone", async ({ page }) => {
  await page.goto("/chat/new");
  await attach(page, "handbook.pdf", pdf(handbook(200, 150, FACT)));
  await expect(page.locator(".attachment-step")).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove handbook.pdf" })).toBeVisible();
  await shot(page, "document-attached");
  await send(page, "What does the handbook say about power?");
  const cite = page.getByRole("button", { name: "handbook.pdf, p. 150" });
  await cite.click();
  await expect(page.getByRole("textbox", { name: "Page" })).toHaveValue("150");
  await expect(page.locator(".doc-page canvas")).toBeVisible();
  await shot(page, "document-page");
  await accessible(page);
  await noSidewaysScroll(page);
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await expect(page.getByText(FACT)).toBeVisible();
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByText("Section 151:")).toBeVisible();
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await shot(page, "document-text-dark");
});

test("scanned pages are read only after asking", async ({ page }) => {
  await page.goto("/chat/new");
  await attach(page, "invoice.pdf", pdf([["This first page has ordinary text."], []]));
  await expect(page.getByRole("heading", { name: "Read the scanned page?" })).toBeVisible();
  await shot(page, "document-scanned");
  await page.getByRole("button", { name: "Read it", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove invoice.pdf" })).toBeVisible();
  await send(page, "hello");
  await page.getByRole("button", { name: "invoice.pdf" }).first().click();
  await page.getByRole("button", { name: "Next page" }).click();
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await expect(page.getByText("Scanned invoice 7731")).toBeVisible();
});

test("Office files open in the library, and a damaged file says so @phone", async ({ page }) => {
  await page.goto("/chat/new");
  await attach(page, "broken.docx", docx([["Hello"]]).slice(0, 200));
  await expect(page.getByText(/broken\.docx: .*damaged/)).toBeVisible();
  const rows = Array.from({ length: 130 }, (_, i) => [`Shop ${i + 1}`, 1000 + i, new Date("2026-03-05")]);
  await attach(
    page,
    "sales.xlsx",
    xlsx({ North: [["Name", "Sales", "Opened"], ...rows], South: [["Name"], ["Only"]] }),
  );
  await expect(page.getByRole("button", { name: "Remove sales.xlsx" })).toBeVisible();
  await page.goto("/library");
  await page
    .getByRole("button", { name: /sales\.xlsx/ })
    .first()
    .click();
  await expect(page.getByRole("cell", { name: "Shop 1", exact: true })).toBeVisible();
  await shot(page, "document-sheet");
  await noSidewaysScroll(page);
  await page.getByRole("button", { name: "Next block" }).click();
  await expect(page.getByText(/^North, rows \d+ to/)).toBeVisible();
});
