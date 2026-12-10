import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const metadata = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));

await build({
  entryPoints: [path.join(packageRoot, "bin/lixblogs.mjs")],
  outfile: path.join(packageRoot, "dist/lixblogs.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  minify: true,
  treeShaking: true,
  legalComments: "none",
  external: ["@napi-rs/keyring"],
  define: {
    "globalThis.__LIXBLOGS_CLI_VERSION__": JSON.stringify(metadata.version),
  },
});
