import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { BlogApiError } from '../src/api/BlogClient.js';
import { attachMediaToBlog, mediaGenerate, mediaUpload } from '../src/commands/media/index.js';

test('media attachment rebases once a concurrent blog edit changes the revision', async () => {
  const updates = [];
  let reads = 0;
  const blogClient = {
    async get() {
      reads += 1;
      return {
        etag: reads === 1 ? '"old"' : '"current"',
        content: reads === 1 ? [] : [{ id: 'server-edit', type: 'paragraph', content: [] }],
      };
    },
    async update(id, input, options) {
      updates.push({ id, input, options });
      if (updates.length === 1) throw new BlogApiError('revision_conflict', 'Changed', { status: 412 });
      return { id, etag: '"attached"' };
    },
  };

  const result = await attachMediaToBlog({
    blogClient,
    blogId: 'blog-1',
    media: { id: 'media-1', url: 'https://media.example/image.webp' },
    type: 'inline',
    caption: 'Diagram',
  });

  assert.equal(result.etag, '"attached"');
  assert.equal(reads, 2);
  assert.equal(updates[1].options.etag, '"current"');
  assert.equal(updates[1].input.content[0].id, 'server-edit');
  assert.equal(updates[1].input.content[1].props._mediaId, 'media-1');
});

test('mediaUpload rejects unsupported --type values before reading or uploading', async (t) => {
  let uploadCalled = false;
  const readMock = t.mock.method(fs, 'readFile', async () => Buffer.from('img'));
  const mediaClient = {
    async upload() {
      uploadCalled = true;
      return {};
    },
  };

  await assert.rejects(
    () => mediaUpload({
      mediaClient,
      blogClient: {},
      options: { file: 'photo.png', blog: 'blog-1', type: 'avatar' },
    }),
    { message: '--type must be inline or cover.' },
  );

  assert.equal(readMock.mock.callCount(), 0);
  assert.equal(uploadCalled, false);
});

test('mediaUpload rejects unsupported file extensions before calling fs.readFile', async (t) => {
  let uploadCalled = false;
  const readMock = t.mock.method(fs, 'readFile', async () => {
    throw new Error('fs.readFile should not be called');
  });
  const mediaClient = {
    async upload() {
      uploadCalled = true;
      return {};
    },
  };

  await assert.rejects(
    () => mediaUpload({
      mediaClient,
      blogClient: {},
      options: { file: 'notes.txt', blog: 'blog-1', type: 'inline' },
    }),
    /Unsupported image type\./,
  );

  assert.equal(readMock.mock.callCount(), 0);
  assert.equal(uploadCalled, false);
});

test('mediaUpload accepts inline and cover with supported extensions', async (t) => {
  const uploads = [];
  t.mock.method(fs, 'readFile', async () => Buffer.from('webp-bytes'));
  const mediaClient = {
    async upload(payload) {
      uploads.push(payload);
      return { id: 'media-1', url: 'https://media.example/cover.webp' };
    },
  };

  const result = await mediaUpload({
    mediaClient,
    blogClient: {},
    options: { file: 'cover.webp', blog: 'blog-1', type: 'cover' },
  });

  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].mediaType, 'cover');
  assert.equal(uploads[0].mimeType, 'image/webp');
  assert.equal(result.media.id, 'media-1');
});

test('mediaGenerate validates --width, --height, and --seed locally before calling mediaClient.generate', async () => {
  let generateCalled = false;
  const mediaClient = {
    async generate() {
      generateCalled = true;
      return {};
    },
  };

  const invalidCases = [
    [{ width: 'abc' }, /--width must be a whole number from 256 to 2048\./],
    [{ width: '1024px' }, /--width must be a whole number from 256 to 2048\./],
    [{ width: '4000' }, /--width must be a whole number from 256 to 2048\./],
    [{ width: '255' }, /--width must be a whole number from 256 to 2048\./],
    [{ height: '2049' }, /--height must be a whole number from 256 to 2048\./],
    [{ height: '512.5' }, /--height must be a whole number from 256 to 2048\./],
    [{ seed: '-1' }, /--seed must be a non-negative integer\./],
    [{ seed: 'abc' }, /--seed must be a non-negative integer\./],
  ];

  for (const [extra, expectedError] of invalidCases) {
    await assert.rejects(
      () => mediaGenerate({
        mediaClient,
        blogClient: {},
        options: { prompt: 'Editorial illustration', ...extra },
      }),
      expectedError,
    );
  }

  assert.equal(generateCalled, false);
});

test('mediaGenerate passes valid --width, --height, and --seed values through unchanged', async (t) => {
  const calls = [];
  t.mock.method(fs, 'writeFile', async () => {});
  const mediaClient = {
    async generate(payload) {
      calls.push(payload);
      return {
        generationId: 'gen-1',
        mimeType: 'image/png',
        bytes: new Uint8Array([1, 2, 3]),
      };
    },
  };

  const result = await mediaGenerate({
    mediaClient,
    blogClient: {},
    options: {
      prompt: 'Editorial illustration',
      width: '256',
      height: '2048',
      seed: '0',
      output: 'out.png',
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].width, 256);
  assert.equal(calls[0].height, 2048);
  assert.equal(calls[0].seed, 0);
  assert.equal(result.generationId, 'gen-1');
});
