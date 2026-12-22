import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const bundledVersion = globalThis.__LIXBLOGS_CLI_VERSION__;

export const CLI_VERSION = typeof bundledVersion === "string"
  ? bundledVersion
  : JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version;
