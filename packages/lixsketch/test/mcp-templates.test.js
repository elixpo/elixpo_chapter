import assert from 'node:assert/strict';
import test from 'node:test';
import { decryptPublicTemplate, MarketplaceTemplateProvider } from '../src/mcp/templates.js';

// These bytes encode to both `-` and `_`, and 32 of them need padding.
const KEY_BYTES = new Uint8Array(32).fill(0xfb);
const KEY = Buffer.from(KEY_BYTES).toString('base64url');
const SCENE = { shapes: [{ type: 'circle', shapeID: 'template-circle' }] };

async function encrypt(value) {
  const key = await crypto.subtle.importKey('raw', KEY_BYTES, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return Buffer.concat([iv, new Uint8Array(encrypted)]).toString('base64url');
}

// A provider whose fetch records each request and answers with the given body.
function fakeProvider(body, { ok = true, status = 200, baseUrl = 'https://templates.test' } = {}) {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return { ok, status, json: async () => body };
  };
  return { provider: new MarketplaceTemplateProvider({ baseUrl, fetchImpl }), requests };
}

test('decryptPublicTemplate round-trips a scene from unpadded base64url input', async () => {
  assert.match(KEY, /-/);
  assert.match(KEY, /_/);
  assert.notEqual(KEY.length % 4, 0);

  const remainders = new Set();
  // Growing the plaintext one byte at a time covers every padding length.
  for (const padding of ['', 'a', 'aa']) {
    const scene = { ...SCENE, padding };
    const ciphertext = await encrypt(scene);
    remainders.add(ciphertext.length % 4);
    assert.deepEqual(await decryptPublicTemplate(ciphertext, KEY), scene);
  }
  assert.deepEqual([...remainders].sort(), [0, 2, 3]);
});

test('decryptPublicTemplate rejects a bad key or ciphertext', async () => {
  const ciphertext = await encrypt(SCENE);
  const shortKey = Buffer.from(KEY_BYTES.slice(0, 16)).toString('base64url');
  await assert.rejects(decryptPublicTemplate(ciphertext, shortKey), /Template key is not AES-256/);

  const truncated = Buffer.alloc(27).toString('base64url');
  await assert.rejects(decryptPublicTemplate(truncated, KEY), /Template ciphertext is invalid/);

  const tampered = Buffer.from(ciphertext, 'base64url');
  tampered[tampered.length - 1] ^= 1;
  await assert.rejects(decryptPublicTemplate(tampered.toString('base64url'), KEY), { name: 'OperationError' });
});

test('search caps the query and tag and returns the templates', async () => {
  const templates = [{ slug: 'flowchart' }];
  const { provider, requests } = fakeProvider({ templates }, { baseUrl: 'https://templates.test/' });

  assert.equal(provider.baseUrl, 'https://templates.test');
  assert.deepEqual(await provider.search({ query: 'q'.repeat(100), tag: 't'.repeat(30) }), templates);

  const [{ url, options }] = requests;
  assert.equal(url.origin + url.pathname, 'https://templates.test/api/templates');
  assert.equal(url.searchParams.get('q'), 'q'.repeat(80));
  assert.equal(url.searchParams.get('tag'), 't'.repeat(24));
  assert.equal(options.headers.accept, 'application/json');
});

test('search clamps the limit to 1-24 and defaults to 12', async () => {
  const { provider, requests } = fakeProvider({});

  assert.deepEqual(await provider.search(), []);
  assert.equal(requests[0].url.searchParams.has('q'), false);
  assert.equal(requests[0].url.searchParams.has('tag'), false);

  // 0 is treated as "not given", so it becomes 12 rather than 1.
  for (const [limit, expected] of [[undefined, '12'], ['many', '12'], [0, '12'], [-5, '1'], [1, '1'], [24, '24'], [100, '24']]) {
    await provider.search({ limit });
    assert.equal(requests.at(-1).url.searchParams.get('limit'), expected, `limit ${limit}`);
  }
});

test('search and load report a failed request', async () => {
  const withMessage = fakeProvider({ error: 'Marketplace is down' }, { ok: false, status: 503 }).provider;
  await assert.rejects(withMessage.search(), /Marketplace is down/);
  await assert.rejects(withMessage.load('flowchart'), /Marketplace is down/);

  const withoutMessage = fakeProvider({}, { ok: false, status: 500 }).provider;
  await assert.rejects(withoutMessage.search(), /Marketplace request failed \(500\)/);
  await assert.rejects(withoutMessage.load('flowchart'), /Template request failed \(500\)/);
});

test('load rejects a bad slug without making a request', async () => {
  const { provider, requests } = fakeProvider({});
  for (const slug of ['', undefined, 'Flowchart', '../x', 'a/b', 'a'.repeat(81)]) {
    await assert.rejects(provider.load(slug), /Template slug is invalid/, `slug ${slug}`);
  }
  assert.equal(requests.length, 0);
});

test('load decrypts the snapshot and keeps the key and ciphertext out of the metadata', async () => {
  const template = {
    slug: 'flowchart',
    title: 'Flowchart',
    encryptedData: await encrypt(SCENE),
    encryptedDocData: 'encrypted-document',
    publicKey: KEY,
  };
  const { provider, requests } = fakeProvider({ template });

  const { metadata, scene } = await provider.load('flowchart');

  assert.equal(requests[0].url.pathname, '/api/templates/flowchart');
  assert.equal(requests[0].url.searchParams.get('snapshot'), '1');
  assert.deepEqual(scene, SCENE);
  assert.equal(metadata.title, 'Flowchart');
  assert.equal(metadata.encryptedData, undefined);
  assert.equal(metadata.encryptedDocData, undefined);
  assert.equal(metadata.publicKey, undefined);
});

test('load throws when the snapshot is missing', async () => {
  for (const body of [{}, { template: { publicKey: KEY } }, { template: { encryptedData: 'data' } }]) {
    await assert.rejects(fakeProvider(body).provider.load('flowchart'), /Template snapshot is unavailable/);
  }
});

test('the constructor throws when no fetch is available', (context) => {
  assert.throws(() => new MarketplaceTemplateProvider({ fetchImpl: null }), /requires fetch/);

  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = undefined;
  assert.throws(() => new MarketplaceTemplateProvider(), /requires fetch/);
});
