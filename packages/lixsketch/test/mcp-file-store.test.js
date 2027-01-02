import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileSceneStore } from '../src/mcp/fileStore.js';
import { applyScenePatch, createEmptyScene } from '../src/mcp/scene.js';

test('file scene store creates and atomically replaces a private scene file', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'lixsketch-mcp-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, 'canvas.lixjson');
  const store = new FileSceneStore(filePath);

  const initial = await store.read();
  const changed = applyScenePatch(initial, [
    { op: 'add', shape: { type: 'circle', shapeID: 'stored-circle', x: 80, y: 80, rx: 40, ry: 40 } },
  ]).scene;
  await store.write(changed);

  const stored = JSON.parse(await readFile(filePath, 'utf8'));
  assert.equal(stored.mcpRevision, 1);
  assert.equal(stored.shapes[0].shapeID, 'stored-circle');
  // Windows does not support POSIX permission bits (returns 0o666 instead of 0o600).
  if (process.platform !== 'win32') {
    assert.equal((await stat(filePath)).mode & 0o777, 0o600);
  }
});

test('file scene store can write again after a filesystem error', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'lixsketch-mcp-retry-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const blockedParent = join(directory, 'blocked');
  await writeFile(blockedParent, 'not a directory');
  const filePath = join(blockedParent, 'canvas.lixjson');
  const store = new FileSceneStore(filePath);

  let firstError;
  try {
    await store.write(applyScenePatch(createEmptyScene('First'), [
      { op: 'add', shape: { type: 'circle', shapeID: 'first-circle', x: 20, y: 20, rx: 10, ry: 10 } },
    ]).scene);
  } catch (error) {
    firstError = error;
  }
  assert.ok(firstError);
  assert.ok(['EEXIST', 'ENOTDIR'].includes(firstError.code));

  await rm(blockedParent);
  await mkdir(blockedParent);
  const recovered = applyScenePatch(createEmptyScene('Recovered'), [
    { op: 'add', shape: { type: 'rectangle', shapeID: 'recovered-rectangle', x: 30, y: 40, width: 50, height: 60 } },
  ]).scene;

  await store.write(recovered);

  const stored = JSON.parse(await readFile(filePath, 'utf8'));
  assert.equal(stored.name, 'Recovered');
  assert.equal(stored.shapes[0].shapeID, 'recovered-rectangle');
});

test('file scene store preserves the order of queued writes', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'lixsketch-mcp-order-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, 'canvas.lixjson');
  const store = new FileSceneStore(filePath);
  const first = createEmptyScene('First queued write');
  const second = createEmptyScene('Second queued write');

  await Promise.all([store.write(first), store.write(second)]);

  const stored = JSON.parse(await readFile(filePath, 'utf8'));
  assert.equal(stored.name, 'Second queued write');
});
