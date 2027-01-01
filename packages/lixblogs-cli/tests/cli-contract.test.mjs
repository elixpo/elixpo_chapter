import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  EXIT_CODES,
  errorEnvelope,
  jsonEnvelope,
  normalizeCommand,
  requireConfirmation,
} from '../src/cli/contract.js';
import { commandHelp, GLOBAL_HELP } from '../src/cli/help.js';

test('top-level authentication commands preserve auth aliases', () => {
  assert.deepEqual(normalizeCommand(['login']), ['auth', 'login']);
  assert.deepEqual(normalizeCommand(['whoami']), ['auth', 'whoami']);
  assert.deepEqual(normalizeCommand(['use', 'work']), ['auth', 'use', 'work']);
  assert.deepEqual(normalizeCommand(['blog', 'list']), ['blog', 'list']);
});

test('machine errors have a stable redaction-friendly shape', () => {
  assert.deepEqual(errorEnvelope({ code: 'invalid_input', message: 'Bad input', hint: 'Fix it', requestId: 'r1' }), {
    schemaVersion: 1,
    ok: false,
    error: { code: 'invalid_input', message: 'Bad input', hint: 'Fix it', requestId: 'r1' },
  });
});

test('JSON output uses a versioned object envelope for command results and arrays', () => {
  assert.deepEqual(jsonEnvelope({ ok: true, data: { id: 'blog-1' } }), {
    schemaVersion: 1,
    ok: true,
    data: { id: 'blog-1' },
  });
  assert.deepEqual(jsonEnvelope([{ id: 'blog-1' }]), {
    schemaVersion: 1,
    data: [{ id: 'blog-1' }],
  });
});

test('state transitions fail closed without explicit approval', () => {
  assert.throws(
    () => requireConfirmation({}, 'Publishing this blog'),
    (error) => error.code === 'confirmation_required' && error.exitCode === EXIT_CODES.CONFIRMATION,
  );
  assert.doesNotThrow(() => requireConfirmation({ yes: true }, 'Publishing this blog'));
});

test('CLI entrypoint exposes bearer-authenticated Cloudinary integration commands', () => {
  const entrypoint = readFileSync(new URL('../bin/lixblogs.mjs', import.meta.url), 'utf8');
  assert.match(entrypoint, /'cloudinary-status':/);
  assert.match(entrypoint, /'cloudinary-disconnect':/);
  assert.match(entrypoint, /disconnect:/);
});

test('global help documents integrations, media, history, and comment controls', () => {
  assert.match(GLOBAL_HELP, /integrations cloudinary-status/);
  assert.match(GLOBAL_HELP, /integrations cloudinary-disconnect --yes/);
  assert.match(GLOBAL_HELP, /integrations pollinations-status/);
  assert.match(GLOBAL_HELP, /media generate\s+--prompt/);
  assert.match(GLOBAL_HELP, /media delete\s+<media-id> --yes/);
  assert.match(GLOBAL_HELP, /blog restore-version <id>/);
  assert.match(GLOBAL_HELP, /comment reply\s+<blog-id>/);
  assert.match(GLOBAL_HELP, /disconnect cloudinary --yes/);
});

test('command help resolves canonical commands and top-level aliases', () => {
  assert.match(commandHelp(['blog', 'list']), /^lixblogs blog list —/m);
  assert.match(commandHelp(['blog', 'get', 'abc']), /^lixblogs blog get —/m);
  assert.match(commandHelp(['login']), /^lixblogs login —/m);
  assert.match(commandHelp(['use', 'work']), /^lixblogs use —/m);
  assert.match(commandHelp(['register']), /^lixblogs register —/m);
  assert.match(commandHelp(['version']), /^lixblogs version —/m);
  assert.match(commandHelp(['skill', 'install']), /--force/);
  assert.equal(commandHelp([]), null);
  assert.equal(commandHelp(['not-a-command']), null);
});

test('version command reports the package version as JSON', () => {
  const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const entrypoint = fileURLToPath(new URL('../bin/lixblogs.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [entrypoint, 'version', '--json'], { encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).version, packageJson.version);
});

test('command help keeps README-documented contest and blog flags', () => {
  for (const flag of ['--problem', '--rules', '--allowed-target', '--require-bio', '--tag <topic>', '--eligible-user', '--clear-eligible-users']) {
    assert.match(commandHelp(['contest', 'create']) + commandHelp(['contest', 'edit']), new RegExp(flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  for (const flag of ['--emoji', '--cover <url>', '--member-only', '--secret', '--dry-run']) {
    assert.match(commandHelp(['blog', 'create']), new RegExp(flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.match(commandHelp(['blog', 'create']), /cover zoom factor, 0\.5 to 4 \(1 = no zoom\)/);
  assert.match(commandHelp(['blog', 'edit']), /cover zoom factor, 0\.5 to 4 \(1 = no zoom\)/);
});

test('notification command routes through module scope and reports missing credentials as JSON', () => {
  const entrypoint = fileURLToPath(new URL('../bin/lixblogs.mjs', import.meta.url));
  const result = spawnSync(
    process.execPath,
    [entrypoint, 'notification', 'list', '--json', '--profile', '__missing_test_profile__', '--allow-insecure-fallback'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIXBLOGS_TOKEN: '',
        LIXBLOGS_TOKEN_FILE: '',
      },
    },
  );

  assert.doesNotMatch(result.stderr, /ReferenceError/);
  assert.notEqual(result.status, 0);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.error?.code);
});

test('every ROUTES handler in bin/lixblogs.mjs resolves to a top-level run* function', () => {
  const entrypoint = readFileSync(new URL('../bin/lixblogs.mjs', import.meta.url), 'utf8');
  const topLevelHandlers = new Set(
    [...entrypoint.matchAll(/^async function (run[A-Z]\w*)\(/gm)].map((match) => match[1]),
  );
  const routesMatch = entrypoint.match(/const ROUTES = \{([\s\S]*?)^\};/m);
  assert.ok(routesMatch, 'Expected ROUTES table in bin/lixblogs.mjs');

  const referencedHandlers = [...routesMatch[1].matchAll(/\b(run[A-Z]\w*)\b/g)].map((match) => match[1]);
  assert.ok(referencedHandlers.length > 0);
  for (const handlerName of referencedHandlers) {
    assert.ok(topLevelHandlers.has(handlerName), `Expected top-level declaration for ${handlerName}`);
  }
});
