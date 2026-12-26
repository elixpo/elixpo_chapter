// Starts every run from an empty database.
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { STATE } from "./env.mjs";

rmSync(STATE, { recursive: true, force: true });
const d1 = (...args) =>
  execFileSync("npx", ["wrangler", "d1", ...args, "--local", "--persist-to", STATE], {
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, CI: "1" },
  });
d1("migrations", "apply", "elixpochat");
// Enough extra credits for every test to run on the free plan.
d1(
  "execute",
  "elixpochat",
  "--command",
  "INSERT INTO credit_purchases VALUES ('test', 'dev-user-local', 100000, 'USD', 0, 0)",
);
