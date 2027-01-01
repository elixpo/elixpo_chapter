import test from 'node:test';
import assert from 'node:assert/strict';
import {
  recentReading,
  readingProgressFor,
  rememberReadingProgress,
  clearReadingProgress,
} from '../src/utils/readingProgress.js';

const STORAGE_KEY = 'lixblogs:recent-reading:v1';

function stubBrowser(pathname = '/blog/post-1') {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
    clear: () => store.clear(),
  };
  globalThis.window = { location: { pathname } };
  return store;
}

function withoutBrowser() {
  delete globalThis.window;
  delete globalThis.localStorage;
}

test('rememberReadingProgress clamps progress and keeps only entries between 0.02 and 0.9', () => {
  stubBrowser();

  rememberReadingProgress({ blogId: 'a', title: 'A', url: '/a', progress: 2 });
  assert.equal(readingProgressFor('a'), null, 'progress above 1 clamps to 1 and removes the entry');

  rememberReadingProgress({ blogId: 'a', title: 'A', url: '/a', progress: -1 });
  assert.equal(readingProgressFor('a'), null, 'progress below 0 clamps to 0 and removes the entry');

  rememberReadingProgress({ blogId: 'a', title: 'A', url: '/a', progress: 0.5 });
  assert.equal(readingProgressFor('a').progress, 0.5);

  rememberReadingProgress({ blogId: 'a', title: 'A', url: '/a', progress: 0.02 });
  assert.equal(readingProgressFor('a').progress, 0.02, '0.02 is kept');

  rememberReadingProgress({ blogId: 'a', title: 'A', url: '/a', progress: 0.89 });
  assert.equal(readingProgressFor('a').progress, 0.89, '0.89 is kept');

  rememberReadingProgress({ blogId: 'a', title: 'A', url: '/a', progress: 0.9 });
  assert.equal(readingProgressFor('a'), null, '0.9 removes the entry');

  rememberReadingProgress({ blogId: 'b', title: 'B', url: '/b', progress: 0.4 });
  rememberReadingProgress({ blogId: 'b', title: 'B', url: '/b', progress: 0.95 });
  assert.equal(readingProgressFor('b'), null, 'a finished story is removed');

  rememberReadingProgress({ blogId: 'c', title: 'C', url: '/c', progress: 0.5 });
  rememberReadingProgress({ blogId: 'c', title: 'C', url: '/c', progress: 0 });
  assert.equal(readingProgressFor('c'), null, 'a reset story is removed');
});

test('newest entry comes first, list holds at most 5, same blogId replaces old entry', () => {
  stubBrowser();

  for (let i = 1; i <= 6; i += 1) {
    rememberReadingProgress({ blogId: `story-${i}`, title: `Story ${i}`, url: `/story-${i}`, progress: 0.5 });
  }

  assert.deepEqual(
    recentReading().map((item) => item.blogId),
    ['story-6', 'story-5', 'story-4', 'story-3', 'story-2'],
  );
  assert.equal(recentReading().length, 5);

  rememberReadingProgress({ blogId: 'story-4', title: 'Story 4 updated', url: '/story-4', progress: 0.7 });

  assert.deepEqual(
    recentReading().map((item) => item.blogId),
    ['story-4', 'story-6', 'story-5', 'story-3', 'story-2'],
  );
  assert.equal(recentReading().length, 5);
  assert.equal(readingProgressFor('story-4').title, 'Story 4 updated');
  assert.equal(readingProgressFor('story-4').progress, 0.7);
});

test('missing title becomes Untitled story and missing url becomes window.location.pathname', () => {
  stubBrowser('/current/page');

  rememberReadingProgress({ blogId: 'no-meta', progress: 0.5 });

  const entry = readingProgressFor('no-meta');
  assert.equal(entry.title, 'Untitled story');
  assert.equal(entry.url, '/current/page');
  assert.ok(typeof entry.updatedAt === 'number');
});

test('lists are kept per reader', () => {
  stubBrowser();

  rememberReadingProgress({ blogId: 'mine', title: 'Mine', url: '/mine', progress: 0.5, readerKey: 'user-1' });
  rememberReadingProgress({ blogId: 'guest-post', title: 'Guest', url: '/guest', progress: 0.5, readerKey: 'guest' });

  assert.deepEqual(recentReading('user-1').map((item) => item.blogId), ['mine']);
  assert.deepEqual(recentReading('guest').map((item) => item.blogId), ['guest-post']);
  assert.equal(readingProgressFor('guest-post', 'user-1'), null);
  assert.equal(readingProgressFor('mine', 'guest'), null);
  assert.deepEqual(recentReading('someone-else'), []);
  assert.equal(readingProgressFor('mine'), null, 'default reader is guest');
});

test('recentReading returns [] for broken JSON or a stored value that is not an array', () => {
  const store = stubBrowser();

  store.set(`${STORAGE_KEY}:guest`, '{not json');
  assert.deepEqual(recentReading('guest'), []);

  store.set(`${STORAGE_KEY}:guest`, JSON.stringify({ blogId: 'a' }));
  assert.deepEqual(recentReading('guest'), []);

  store.set(`${STORAGE_KEY}:guest`, JSON.stringify('text'));
  assert.deepEqual(recentReading('guest'), []);

  store.set(`${STORAGE_KEY}:guest`, 'null');
  assert.deepEqual(recentReading('guest'), []);
});

test('readingProgressFor finds one story and clearReadingProgress removes only that story', () => {
  stubBrowser();

  rememberReadingProgress({ blogId: 'a', title: 'A', url: '/a', progress: 0.4 });
  rememberReadingProgress({ blogId: 'b', title: 'B', url: '/b', progress: 0.6 });
  rememberReadingProgress({ blogId: 'c', title: 'C', url: '/c', progress: 0.8 });

  const found = readingProgressFor('b');
  assert.equal(found.blogId, 'b');
  assert.equal(found.title, 'B');
  assert.equal(found.url, '/b');
  assert.equal(found.progress, 0.6);
  assert.equal(readingProgressFor('missing'), null);

  clearReadingProgress('b');

  assert.equal(readingProgressFor('b'), null);
  assert.deepEqual(recentReading().map((item) => item.blogId), ['c', 'a']);

  clearReadingProgress('does-not-exist');
  assert.deepEqual(recentReading().map((item) => item.blogId), ['c', 'a']);
});

test('every function is a no-op when window is undefined', () => {
  withoutBrowser();

  assert.doesNotThrow(() =>
    rememberReadingProgress({ blogId: 'a', title: 'A', url: '/a', progress: 0.5 }),
  );
  assert.deepEqual(recentReading(), []);
  assert.equal(readingProgressFor('a'), null);
  assert.doesNotThrow(() => clearReadingProgress('a'));
});
