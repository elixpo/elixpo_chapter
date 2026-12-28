import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  followUser,
  followOrg,
  muteTarget,
  reportBlog,
  toggleCoAuthorVisibility,
  showLess,
  removeInterests,
  fetchFollowMenuState,
} from '../lib/dotsMenuActions.js';

const originalFetch = globalThis.fetch;

function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    return handler(url, options);
  };
  return calls;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('dotsMenuActions error handling and results', () => {
  it('followUser handles 200, 400, 404, 401, 500 fallback, and network error', async () => {
    const calls = mockFetch(async () => jsonResponse({ following: true }));
    const ok = await followUser('alice name');
    assert.deepEqual(ok, { ok: true, data: { following: true } });
    assert.equal(calls[0].url, '/api/users/alice%20name/follow');
    assert.equal(calls[0].options.method, 'POST');

    mockFetch(async () => jsonResponse({ error: 'Cannot follow yourself' }, 400));
    assert.deepEqual(await followUser('alice'), { ok: false, status: 400, error: 'Cannot follow yourself' });

    mockFetch(async () => jsonResponse({ error: 'User not found' }, 404));
    assert.deepEqual(await followUser('missing'), { ok: false, status: 404, error: 'User not found' });

    mockFetch(async () => jsonResponse({ error: 'Not authenticated' }, 401));
    assert.deepEqual(await followUser('alice'), { ok: false, status: 401, error: 'Please sign in again' });

    mockFetch(async () => new Response('upstream error', { status: 500 }));
    assert.deepEqual(await followUser('alice'), { ok: false, status: 500, error: 'Failed to follow' });

    mockFetch(async () => { throw new Error('offline'); });
    assert.deepEqual(await followUser('alice'), { ok: false, error: 'Network error, try again' });
  });

  it('followOrg handles 200, 400, 401, and network failure', async () => {
    const calls = mockFetch(async () => jsonResponse({ following: true }));
    assert.deepEqual(await followOrg('my-org'), { ok: true, data: { following: true } });
    assert.equal(calls[0].url, '/api/orgs/my-org/follow');

    mockFetch(async () => jsonResponse({ error: 'Cannot follow your own publication' }, 400));
    assert.deepEqual(await followOrg('my-org'), {
      ok: false,
      status: 400,
      error: 'Cannot follow your own publication',
    });

    mockFetch(async () => jsonResponse({ error: 'Not authenticated' }, 401));
    assert.deepEqual(await followOrg('my-org'), { ok: false, status: 401, error: 'Please sign in again' });

    mockFetch(async () => { throw new Error('timeout'); });
    assert.deepEqual(await followOrg('my-org'), { ok: false, error: 'Network error, try again' });
  });

  it('muteTarget sends target payload and surfaces 400, 401, 500, and network error', async () => {
    const calls = mockFetch(async () => jsonResponse({ ok: true }));
    const res = await muteTarget({ targetType: 'tag', targetId: 'js', blogId: 'b1' });
    assert.deepEqual(res, { ok: true, data: { ok: true } });
    assert.equal(calls[0].url, '/api/mutes');
    assert.deepEqual(JSON.parse(calls[0].options.body), { targetType: 'tag', targetId: 'js', blogId: 'b1' });

    mockFetch(async () => jsonResponse({ error: 'Cannot mute yourself' }, 400));
    assert.deepEqual(await muteTarget({ targetType: 'author', targetId: 'u1' }), {
      ok: false,
      status: 400,
      error: 'Cannot mute yourself',
    });

    mockFetch(async () => jsonResponse({}, 401));
    assert.deepEqual(await muteTarget({ targetType: 'author', targetId: 'u1' }), {
      ok: false,
      status: 401,
      error: 'Please sign in again',
    });

    mockFetch(async () => { throw new Error('ECONNREFUSED'); });
    assert.deepEqual(await muteTarget({ targetType: 'org', targetId: 'o1' }), {
      ok: false,
      error: 'Network error, try again',
    });
  });

  it('reportBlog distinguishes fresh report, already: true, 400, 401, and network failure', async () => {
    const calls = mockFetch(async () => jsonResponse({ ok: true }));
    const first = await reportBlog('blog-1');
    assert.equal(first.ok, true);
    assert.equal(first.already, false);
    assert.equal(calls[0].url, '/api/blogs/blog-1/report');

    mockFetch(async () => jsonResponse({ ok: true, already: true }));
    const dup = await reportBlog('blog-1');
    assert.equal(dup.ok, true);
    assert.equal(dup.already, true);

    mockFetch(async () => jsonResponse({ error: "You can't report a post you manage" }, 400));
    assert.deepEqual(await reportBlog('blog-1'), {
      ok: false,
      status: 400,
      error: "You can't report a post you manage",
    });

    mockFetch(async () => jsonResponse({}, 401));
    assert.deepEqual(await reportBlog('blog-1'), { ok: false, status: 401, error: 'Please sign in again' });

    mockFetch(async () => { throw new Error('offline'); });
    assert.deepEqual(await reportBlog('blog-1'), { ok: false, error: 'Network error, try again' });
  });

  it('toggleCoAuthorVisibility uses PUT and handles 401, 500, and network error', async () => {
    const calls = mockFetch(async () => jsonResponse({ ok: true }));
    const res = await toggleCoAuthorVisibility({ slugid: 'b1', showOnProfile: false });
    assert.equal(res.ok, true);
    assert.equal(calls[0].options.method, 'PUT');
    assert.deepEqual(JSON.parse(calls[0].options.body), { slugid: 'b1', showOnProfile: false });

    mockFetch(async () => jsonResponse({}, 401));
    assert.deepEqual(await toggleCoAuthorVisibility({ slugid: 'b1', showOnProfile: false }), {
      ok: false,
      status: 401,
      error: 'Please sign in again',
    });

    mockFetch(async () => jsonResponse({ error: 'Server failed' }, 500));
    assert.deepEqual(await toggleCoAuthorVisibility({ slugid: 'b1', showOnProfile: false }), {
      ok: false,
      status: 500,
      error: 'Server failed',
    });

    mockFetch(async () => { throw new Error('offline'); });
    assert.deepEqual(await toggleCoAuthorVisibility({ slugid: 'b1', showOnProfile: false }), {
      ok: false,
      error: 'Network error, try again',
    });
  });

  it('showLess and removeInterests validate signals, empty tags, 401, and errors', async () => {
    const calls = mockFetch(async () => jsonResponse({ ok: true }));
    const sig = await showLess({ blogId: 'b1', tags: ['edge'] });
    assert.equal(sig.ok, true);
    assert.deepEqual(JSON.parse(calls[0].options.body), {
      blogId: 'b1',
      tags: ['edge'],
      type: 'show_less',
      weight: -2,
    });

    mockFetch(async () => { throw new Error('offline'); });
    assert.deepEqual(await showLess({ blogId: 'b1', tags: [] }), {
      ok: false,
      error: 'Network error, try again',
    });

    const emptyCalls = mockFetch(async () => { throw new Error('should not fetch'); });
    assert.deepEqual(await removeInterests([]), { ok: true, data: null });
    assert.equal(emptyCalls.length, 0);

    const patchCalls = mockFetch(async () => jsonResponse({ ok: true, interests: ['rust'] }));
    assert.deepEqual(await removeInterests(['js']), {
      ok: true,
      data: { ok: true, interests: ['rust'] },
    });
    assert.equal(patchCalls[0].options.method, 'PATCH');

    mockFetch(async () => jsonResponse({ error: 'Invalid' }, 400));
    assert.deepEqual(await removeInterests(['js']), { ok: false, status: 400, error: 'Invalid' });

    mockFetch(async () => jsonResponse({}, 401));
    assert.deepEqual(await removeInterests(['js']), { ok: false, status: 401, error: 'Please sign in again' });
  });

  it('fetchFollowMenuState resolves independent lookups even if one request rejects or returns 500', async () => {
    mockFetch(async (url) => {
      if (url.startsWith('/api/users/')) throw new Error('network down');
      if (url.startsWith('/api/orgs/')) return jsonResponse({ following: true });
      if (url.startsWith('/api/blogs/invite')) {
        return jsonResponse({
          collaborators: [{ id: 'u-me', status: 'accepted', show_on_profile: 0 }],
        });
      }
      return jsonResponse({}, 404);
    });

    const state = await fetchFollowMenuState({
      authorUsername: 'alice',
      orgSlug: 'elixpo',
      blogId: 'b1',
      userId: 'u-me',
      authorId: 'u-other',
    });

    assert.equal('fAuthor' in state, false);
    assert.equal(state.fOrg, true);
    assert.equal(state.coAuthorVisible, false);
  });
});
