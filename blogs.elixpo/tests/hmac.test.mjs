// Tests for lib/hmac.js — HMAC-SHA256 helpers for verifying inbound webhooks.
// Run: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { hmacHex, verifyHmacHex } from '../lib/hmac.js';

const SECRET = 'test-secret-🔑';

function refHmac(payload) {
  return createHmac('sha256', SECRET).update(payload).digest('hex');
}

test('hmacHex matches node:crypto for ASCII payload', async () => {
  const payload = 'hello world';
  const expected = refHmac(payload);
  const actual = await hmacHex(payload, SECRET);
  assert.equal(actual, expected);
});

test('hmacHex matches node:crypto for non-ASCII payload', async () => {
  const payload = 'café 🎉 日本語';
  const expected = refHmac(payload);
  const actual = await hmacHex(payload, SECRET);
  assert.equal(actual, expected);
});

test('hmacHex matches node:crypto for empty payload', async () => {
  const payload = '';
  const expected = refHmac(payload);
  const actual = await hmacHex(payload, SECRET);
  assert.equal(actual, expected);
});

test('verifyHmacHex accepts correct signature', async () => {
  const payload = 'payload-123';
  const sig = refHmac(payload);
  assert.equal(await verifyHmacHex(payload, sig, SECRET), true);
});

test('verifyHmacHex accepts UPPERCASE signature', async () => {
  const payload = 'payload-123';
  const sig = refHmac(payload).toUpperCase();
  assert.equal(await verifyHmacHex(payload, sig, SECRET), true);
});

test('verifyHmacHex accepts signature with surrounding spaces', async () => {
  const payload = 'payload-123';
  const sig = `  ${refHmac(payload)}  `;
  assert.equal(await verifyHmacHex(payload, sig, SECRET), true);
});

test('verifyHmacHex accepts mixed case with spaces', async () => {
  const payload = 'payload-123';
  const sig = `  ${refHmac(payload).toUpperCase()}  `;
  assert.equal(await verifyHmacHex(payload, sig, SECRET), true);
});

test('verifyHmacHex rejects wrong signature', async () => {
  const payload = 'payload-123';
  const wrongSig = '0'.repeat(64);
  assert.equal(await verifyHmacHex(payload, wrongSig, SECRET), false);
});

test('verifyHmacHex rejects truncated signature (different length)', async () => {
  const payload = 'payload-123';
  const sig = refHmac(payload);
  const truncated = sig.slice(0, -4); // 60 chars instead of 64
  assert.equal(await verifyHmacHex(payload, truncated, SECRET), false);
});

test('verifyHmacHex rejects extended signature (different length)', async () => {
  const payload = 'payload-123';
  const sig = refHmac(payload) + '0000'; // 68 chars instead of 64
  assert.equal(await verifyHmacHex(payload, sig, SECRET), false);
});

test('verifyHmacHex rejects different payload', async () => {
  const sig = refHmac('payload-123');
  assert.equal(await verifyHmacHex('different-payload', sig, SECRET), false);
});

test('verifyHmacHex rejects different secret', async () => {
  const payload = 'payload-123';
  const sig = refHmac(payload);
  assert.equal(await verifyHmacHex(payload, sig, 'different-secret'), false);
});

test('verifyHmacHex returns false for empty signature', async () => {
  assert.equal(await verifyHmacHex('payload', '', SECRET), false);
});

test('verifyHmacHex returns false for null signature', async () => {
  assert.equal(await verifyHmacHex('payload', null, SECRET), false);
});

test('verifyHmacHex returns false for empty secret', async () => {
  const sig = refHmac('payload');
  assert.equal(await verifyHmacHex('payload', sig, ''), false);
});

test('verifyHmacHex returns false for null secret', async () => {
  const sig = refHmac('payload');
  assert.equal(await verifyHmacHex('payload', sig, null), false);
});

test('verifyHmacHex returns false for non-string signature: number', async () => {
  const sig = refHmac('payload');
  assert.equal(await verifyHmacHex('payload', 123, SECRET), false);
});

test('verifyHmacHex returns false for non-string signature: object', async () => {
  const sig = refHmac('payload');
  assert.equal(await verifyHmacHex('payload', {}, SECRET), false);
});

test('verifyHmacHex returns false for non-string signature: array', async () => {
  const sig = refHmac('payload');
  assert.equal(await verifyHmacHex('payload', [], SECRET), false);
});

test('verifyHmacHex returns false for non-string signature: boolean', async () => {
  const sig = refHmac('payload');
  assert.equal(await verifyHmacHex('payload', true, SECRET), false);
});