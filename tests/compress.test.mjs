import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compressBlogContent,
  decompressBlogContent,
  isCompressed,
} from '../lib/compress.js';

const roundTrip = (data) => {
  const stored = compressBlogContent(data);
  assert.equal(isCompressed(stored), true);
  assert.deepEqual(decompressBlogContent(stored), data);
  return stored;
};

test('known lz1 output is unchanged for content that hits no prototype key', () => {
  const data = [{
    t: 'Hello world! Café 🎉 — nested "quotes" and repeated words: hello world, hello world.',
  }];
  assert.equal(
    compressBlogContent(data),
    'lz1:AFsAewAiAHQAIgA6ACIASABlAGwAbABvACAAdwBvAHIAbABkACEAIABDAGEAZgDDAKkAIADwAJ8AjgCJACAA4gCAAJQAIABuAGUAcwB0AGUAZAAgAFwAIgBxAHUAbwEmAHMBKgAgAGEAbgEoAHIAZQBwAGUAYQEmASgBDQByAGQAcwA6ACAAaAEIAQoBDAEOARAALAFCAUQBCwE9ARAALgAiAH0AXQ==',
  );
});

test('legacy lz: and raw JSON content still decode', () => {
  assert.deepEqual(
    decompressBlogContent('lz:AFsAewAiAHQAIgA6ACIAaABlAGwAbABvACAAdwBvAHIAbABkACIAfQBd'),
    [{ t: 'hello world' }],
  );
  assert.deepEqual(decompressBlogContent('[{"t":"raw"}]'), [{ t: 'raw' }]);
  assert.equal(isCompressed('[{"t":"raw"}]'), false);
  assert.equal(isCompressed(null), false);
});

test('round-trips empty array, ASCII, emoji and non-ASCII text', () => {
  roundTrip([]);
  roundTrip([{ t: 'a'.repeat(500) + ' the quick brown fox jumps over the lazy dog' }]);
  roundTrip([{ t: '🎉🚀 café naïve 日本語 한국어 مرحبا — “curly” \u0000\n' }]);
});

test('round-trips every Object.prototype property name repeated 50 times', () => {
  for (const prop of Object.getOwnPropertyNames(Object.prototype)) {
    const text = Array.from({ length: 50 }, () => `${prop} `).join('');
    roundTrip([{ t: text }]);
  }
  // Reproduction from #645
  assert.deepEqual(
    decompressBlogContent(
      compressBlogContent([{ t: Array.from({ length: 40 }, () => 'toString ').join('') }]),
    ),
    [{ t: Array.from({ length: 40 }, () => 'toString ').join('') }],
  );
});

test('round-trips a document that fills the 65,536-entry dictionary', () => {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ,.()';
  let seed = 42;
  let text = '';
  for (let i = 0; i < 240000; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    text += chars[seed % chars.length];
  }
  const stored = roundTrip([{ t: text }]);
  assert.ok(stored.startsWith('lz1:'));
  // Last dictionary code emitted proves the 65,536-entry cap was reached.
  const bytes = Buffer.from(stored.slice(4), 'base64');
  let maxCode = 0;
  for (let i = 0; i < bytes.length; i += 2) {
    maxCode = Math.max(maxCode, (bytes[i] << 8) | bytes[i + 1]);
  }
  assert.equal(maxCode, 65535);
});
