import assert from 'node:assert/strict';
import test from 'node:test';
import { getBlogCanonicalPath } from '../lib/blogUrl.js';

const post = { id: 'b17', slug: 'first-post', slugid: 'p42', author_username: 'river' };
const orgPost = { ...post, published_as: 'org:9', org_slug: 'editors' };
const collectionPost = { ...orgPost, collection_slug: 'field-notes' };

function database(row) {
  return {
    prepare: () => ({
      bind: () => ({ first: async () => row }),
    }),
  };
}

for (const [name, row, expected] of [
  ['personal', post, '/river/first-post'],
  ['organization', orgPost, '/editors/first-post'],
  ['collection', collectionPost, '/editors/field-notes/first-post'],
  ['missing organization', { ...collectionPost, org_slug: null }, '/river/first-post'],
  ['missing slug', { ...post, slug: null }, '/river/p42'],
  ['missing both slugs', { ...post, slug: null, slugid: null }, '/river/b17'],
  ['missing row', null, '/b17'],
]) {
  test(`canonical blog URL: ${name}`, async () => {
    assert.equal(await getBlogCanonicalPath(database(row), post.id), expected);
  });
}

test('secret posts omit author, organization, collection and slug', async () => {
  const db = database({ ...collectionPost, secret: 1 });
  assert.equal(await getBlogCanonicalPath(db, post.id), '/b17');
});

test('a failed query falls back to the requested blog ID', async () => {
  const db = { prepare: () => { throw new Error('database unavailable'); } };
  assert.equal(await getBlogCanonicalPath(db, post.id), '/b17');
});

test('an empty ID returns null without querying the database', async () => {
  let queries = 0;
  const db = { prepare: () => { queries++; } };
  assert.equal(await getBlogCanonicalPath(db, ''), null);
  assert.equal(queries, 0);
});
