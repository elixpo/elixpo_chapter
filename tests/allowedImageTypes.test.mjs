import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED_IMAGE_EXTENSIONS,
  ALLOWED_IMAGE_MIME_TYPES,
  IMAGE_ACCEPT_ATTR,
  isAllowedImage,
  isAllowedMime,
} from '../src/utils/allowedImageTypes.js';

test('allowlist arrays are frozen and IMAGE_ACCEPT_ATTR joins MIME types with commas', () => {
  assert.strictEqual(Object.isFrozen(ALLOWED_IMAGE_MIME_TYPES), true);
  assert.strictEqual(Object.isFrozen(ALLOWED_IMAGE_EXTENSIONS), true);
  assert.strictEqual(IMAGE_ACCEPT_ATTR, ALLOWED_IMAGE_MIME_TYPES.join(','));
});

test('every allowed MIME type passes isAllowedImage and isAllowedMime in lower and upper case', () => {
  for (const mime of ALLOWED_IMAGE_MIME_TYPES) {
    assert.strictEqual(isAllowedMime(mime), true);
    assert.strictEqual(isAllowedMime(mime.toUpperCase()), true);
    assert.strictEqual(isAllowedImage({ type: mime, name: 'file' }), true);
    assert.strictEqual(isAllowedImage({ type: mime.toUpperCase(), name: 'file' }), true);
  }
});

test('disallowed MIME types are rejected by both isAllowedImage and isAllowedMime', () => {
  const disallowed = ['image/gif', 'image/heic', 'image/tiff', 'application/pdf', 'video/mp4'];
  for (const mime of disallowed) {
    assert.strictEqual(isAllowedMime(mime), false);
    assert.strictEqual(isAllowedMime(mime.toUpperCase()), false);
    assert.strictEqual(isAllowedImage({ type: mime, name: 'file' }), false);
    assert.strictEqual(isAllowedImage({ type: mime.toUpperCase(), name: 'file' }), false);
  }
});

test('isAllowedImage falls back to file name extension when type is empty', () => {
  assert.strictEqual(isAllowedImage({ type: '', name: 'photo.jpg' }), true);
  assert.strictEqual(isAllowedImage({ type: '', name: 'photo.JPEG' }), true);
  assert.strictEqual(isAllowedImage({ type: '', name: 'vector.svg' }), true);
  assert.strictEqual(isAllowedImage({ type: '', name: 'pic.webp' }), true);
  assert.strictEqual(isAllowedImage({ name: 'cover.avif' }), true);
  assert.strictEqual(isAllowedImage({ name: 'icon.png' }), true);
  assert.strictEqual(isAllowedImage({ name: 'bitmap.bmp' }), true);

  assert.strictEqual(isAllowedImage({ type: '', name: 'anim.gif' }), false);
  assert.strictEqual(isAllowedImage({ type: '', name: 'doc.pdf' }), false);
  assert.strictEqual(isAllowedImage({ type: '', name: 'noextension' }), false);
});

test('isAllowedMime has no extension fallback', () => {
  assert.strictEqual(isAllowedMime('photo.jpg'), false);
  assert.strictEqual(isAllowedMime('.png'), false);
});

test('null, undefined, {}, and empty string return false', () => {
  for (const input of [null, undefined, {}, '']) {
    assert.strictEqual(isAllowedImage(input), false);
    assert.strictEqual(isAllowedMime(input), false);
  }
});
