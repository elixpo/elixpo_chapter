#!/usr/bin/env node
// Start `wrangler dev` with dotenv loading disabled (#263).
//
// npm runs scripts through cmd.exe on Windows, and cmd.exe cannot parse the
// POSIX `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false wrangler ...` prefix.
// Setting the variable here and spawning Wrangler with the current Node keeps
// the same behaviour on Windows, macOS and Linux.

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

export const WRANGLER_ENV_OVERRIDES = {
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
};

export function buildWranglerDevArgs(argv = process.argv.slice(2)) {
  return ['dev', ...argv];
}

export function buildWranglerDevEnv(baseEnv = process.env) {
  return { ...baseEnv, ...WRANGLER_ENV_OVERRIDES };
}

function main() {
  const wranglerBin = require.resolve('wrangler/bin/wrangler.js');
  const child = spawn(process.execPath, [wranglerBin, ...buildWranglerDevArgs()], {
    stdio: 'inherit',
    env: buildWranglerDevEnv(),
  });

  child.on('error', (error) => {
    console.error(`wrangler-dev: ${error.message}`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
