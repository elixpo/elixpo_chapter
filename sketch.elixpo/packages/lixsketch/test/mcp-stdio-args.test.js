import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArguments } from '../src/mcp/stdioArgs.js';

test('parseArguments uses built-in defaults and env overrides', () => {
  assert.deepEqual(parseArguments([], {}), {
    scene: './lixsketch-mcp.lixjson',
    remote: '',
    workspace: '',
    marketplaceUrl: 'https://sketch.elixpo.com',
  });

  assert.deepEqual(
    parseArguments([], {
      LIXSKETCH_SCENE_FILE: './env-scene.lixjson',
      LIXSKETCH_REMOTE_URL: 'https://env.example',
      LIXSKETCH_WORKSPACE_ID: 'lx-env',
      LIXSKETCH_MARKETPLACE_URL: 'https://market.example',
    }),
    {
      scene: './env-scene.lixjson',
      remote: 'https://env.example',
      workspace: 'lx-env',
      marketplaceUrl: 'https://market.example',
    },
  );
});

test('parseArguments parses each value flag', () => {
  assert.deepEqual(
    parseArguments(
      [
        '--scene',
        './custom.lixjson',
        '--remote',
        'https://sketch.example',
        '--workspace',
        'lx-123',
        '--marketplace-url',
        'https://plugins.example',
      ],
      {},
    ),
    {
      scene: './custom.lixjson',
      remote: 'https://sketch.example',
      workspace: 'lx-123',
      marketplaceUrl: 'https://plugins.example',
    },
  );
});

test('parseArguments rejects a trailing flag with no value', () => {
  for (const flag of ['--scene', '--remote', '--workspace', '--marketplace-url']) {
    assert.throws(() => parseArguments([flag], {}), { message: `${flag} requires a value` });
  }
});

test('parseArguments rejects a flag followed by another flag', () => {
  assert.throws(() => parseArguments(['--workspace', '--remote', 'https://x'], {}), {
    message: '--workspace requires a value',
  });
  assert.throws(() => parseArguments(['--remote', '--workspace', 'lx-123'], {}), {
    message: '--remote requires a value',
  });
});

test('parseArguments rejects --remote without --workspace or LIXSKETCH_WORKSPACE_ID', () => {
  assert.throws(() => parseArguments(['--remote', 'https://x'], {}), {
    message: '--remote requires --workspace or LIXSKETCH_WORKSPACE_ID',
  });
});

test('parseArguments returns help before other validation for --help and -h', () => {
  assert.equal(parseArguments(['--remote', 'https://x', '--help'], {}).help, true);
  assert.equal(parseArguments(['-h', '--remote'], {}).help, true);
});

test('parseArguments rejects unknown arguments', () => {
  assert.throws(() => parseArguments(['--bogus'], {}), {
    message: 'Unknown argument: --bogus',
  });
});
