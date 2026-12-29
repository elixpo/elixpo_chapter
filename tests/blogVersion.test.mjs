import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getVersionState,
  checkPublishSafety,
  getBlogVersionInfo,
} from '../lib/blog-version.js';

function fakeDb(row = null) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...args) {
          calls.push({ sql, args });
          return {
            async first() {
              return row;
            },
          };
        },
      };
    },
  };
}

test('getVersionState returns draft with zero timestamps when blog is missing', () => {
  assert.deepEqual(getVersionState(null, 100), {
    state: 'draft',
    publishedAt: 0,
    updatedAt: 0,
  });
  assert.deepEqual(getVersionState(undefined), {
    state: 'draft',
    publishedAt: 0,
    updatedAt: 0,
  });
});

test('getVersionState returns draft with publishedAt 0 when status is draft', () => {
  const blog = { status: 'draft', updated_at: 200, published_at: 50 };
  assert.deepEqual(getVersionState(blog, 100), {
    state: 'draft',
    publishedAt: 0,
    updatedAt: 200,
  });
});

test('getVersionState returns behind when upstream updated_at is newer than localUpdatedAt', () => {
  const blog = { status: 'published', updated_at: 300, published_at: 100 };
  assert.deepEqual(getVersionState(blog, 200), {
    state: 'behind',
    publishedAt: 100,
    updatedAt: 300,
  });
});

test('getVersionState returns ahead when edited since publishing and not behind', () => {
  const blog = { status: 'published', updated_at: 300, published_at: 100 };
  assert.deepEqual(getVersionState(blog, 300), {
    state: 'ahead',
    publishedAt: 100,
    updatedAt: 300,
  });
  assert.deepEqual(getVersionState(blog), {
    state: 'ahead',
    publishedAt: 100,
    updatedAt: 300,
  });
});

test('getVersionState returns published when updated_at is at or before published_at', () => {
  const exact = { status: 'published', updated_at: 200, published_at: 200 };
  assert.deepEqual(getVersionState(exact, 200), {
    state: 'published',
    publishedAt: 200,
    updatedAt: 200,
  });

  const older = { status: 'published', updated_at: 150, published_at: 200 };
  assert.deepEqual(getVersionState(older, 150), {
    state: 'published',
    publishedAt: 200,
    updatedAt: 150,
  });
});

test('checkPublishSafety returns unsafe without conflict when blog is missing', async () => {
  const db = fakeDb(null);
  assert.deepEqual(await checkPublishSafety(db, 'blog-404', 100), {
    safe: false,
    currentVersion: 0,
    conflict: false,
  });
  assert.deepEqual(db.calls.map(({ args }) => args), [['blog-404']]);
});

test('checkPublishSafety allows publish when lastKnownUpdatedAt is omitted or zero', async () => {
  const blog = { status: 'draft', updated_at: 250, published_at: null };
  for (const lastKnown of [undefined, null, 0]) {
    const db = fakeDb(blog);
    assert.deepEqual(await checkPublishSafety(db, 'blog-1', lastKnown), {
      safe: true,
      currentVersion: 250,
      conflict: false,
    });
  }
});

test('checkPublishSafety flags conflict when upstream updated_at is newer', async () => {
  const db = fakeDb({ status: 'published', updated_at: 500, published_at: 400 });
  assert.deepEqual(await checkPublishSafety(db, 'blog-1', 450), {
    safe: false,
    currentVersion: 500,
    conflict: true,
  });
  assert.deepEqual(db.calls.map(({ args }) => args), [['blog-1']]);
});

test('checkPublishSafety allows publish when upstream is up to date', async () => {
  const dbAtSame = fakeDb({ status: 'published', updated_at: 500, published_at: 400 });
  assert.deepEqual(await checkPublishSafety(dbAtSame, 'blog-1', 500), {
    safe: true,
    currentVersion: 500,
    conflict: false,
  });

  const dbOlder = fakeDb({ status: 'published', updated_at: 450, published_at: 400 });
  assert.deepEqual(await checkPublishSafety(dbOlder, 'blog-1', 500), {
    safe: true,
    currentVersion: 450,
    conflict: false,
  });
});

test('getBlogVersionInfo returns null when blog is missing', async () => {
  const db = fakeDb(null);
  assert.equal(await getBlogVersionInfo(db, 'blog-404'), null);
  assert.deepEqual(db.calls.map(({ args }) => args), [['blog-404']]);
});

test('getBlogVersionInfo defaults publishedAt to 0 when published_at is null', async () => {
  const draftDb = fakeDb({ status: 'draft', updated_at: 120, published_at: null });
  assert.deepEqual(await getBlogVersionInfo(draftDb, 'blog-1'), {
    status: 'draft',
    updatedAt: 120,
    publishedAt: 0,
    isPublished: false,
    isDraftAhead: false,
  });

  const publishedDb = fakeDb({ status: 'published', updated_at: 120, published_at: null });
  assert.deepEqual(await getBlogVersionInfo(publishedDb, 'blog-2'), {
    status: 'published',
    updatedAt: 120,
    publishedAt: 0,
    isPublished: true,
    isDraftAhead: true,
  });
});

test('getBlogVersionInfo sets isDraftAhead only when published and updated_at exceeds published_at', async () => {
  const aheadDb = fakeDb({ status: 'published', updated_at: 300, published_at: 200 });
  assert.deepEqual(await getBlogVersionInfo(aheadDb, 'blog-1'), {
    status: 'published',
    updatedAt: 300,
    publishedAt: 200,
    isPublished: true,
    isDraftAhead: true,
  });

  const syncedDb = fakeDb({ status: 'published', updated_at: 200, published_at: 200 });
  assert.deepEqual(await getBlogVersionInfo(syncedDb, 'blog-2'), {
    status: 'published',
    updatedAt: 200,
    publishedAt: 200,
    isPublished: true,
    isDraftAhead: false,
  });
});
