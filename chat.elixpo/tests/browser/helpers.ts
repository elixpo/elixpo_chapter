import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

export { expect, type Page, test };

/** Saves a picture for review when SHOTS names a folder. */
export async function shot(page: Page, name: string) {
  if (!process.env.SHOTS) return;
  await page.addStyleTag({ content: "nextjs-portal{display:none!important}" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.SHOTS}/${test.info().project.name}-${name}.png` });
}

export async function send(page: Page, text: string) {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.keyboard.press("Enter");
}

export async function noSidewaysScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

/** Fails on serious accessibility problems and names the elements. */
export async function accessible(page: Page) {
  const { violations } = await new AxeBuilder({ page }).exclude("nextjs-portal").analyze();
  const serious = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}
