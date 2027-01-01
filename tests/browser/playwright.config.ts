import { defineConfig, devices } from "@playwright/test";
import { ENV, MOCK_PORT, PORT } from "./env.mjs";

const executablePath = process.env.CHROMIUM_PATH || undefined;

export default defineConfig({
  testDir: ".",
  outputDir: "./.results",
  // One development server and one database, so tests run in order.
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 15_000 },
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    screenshot: "only-on-failure",
    // Names the step that hangs, where the limit of the whole test would not.
    actionTimeout: 15_000,
    launchOptions: { executablePath },
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "phone", grep: /@phone/, use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } } },
  ],
  webServer: [
    {
      command: "node tests/mock-pollinations.mjs",
      cwd: "../..",
      port: MOCK_PORT,
      env: { PORT: String(MOCK_PORT) },
      reuseExistingServer: false,
    },
    {
      command: `npx next dev --turbopack -p ${PORT}`,
      cwd: "../..",
      url: `http://localhost:${PORT}/api/models`,
      env: ENV,
      timeout: 90_000,
      reuseExistingServer: false,
    },
  ],
});
