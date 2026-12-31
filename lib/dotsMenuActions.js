/**
 * Async API action helpers for BlogDotsMenu.
 * Every helper resolves to { ok: true, data } or { ok: false, error, status? }
 * and never throws on network or HTTP failures.
 */

const NETWORK_ERROR = 'Network error, try again';
const AUTH_ERROR = 'Please sign in again';

async function requestJson(url, options, fallbackError) {
  let res;
  try {
    res = await fetch(url, options);
  } catch {
    return { ok: false, error: NETWORK_ERROR };
  }

  if (res.status === 401) {
    return { ok: false, status: 401, error: AUTH_ERROR };
  }

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: data?.error || fallbackError,
    };
  }

  return { ok: true, data: data ?? {} };
}

function jsonPost(body, method = 'POST') {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export function followUser(username) {
  return requestJson(
    `/api/users/${encodeURIComponent(username)}/follow`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' } },
    'Failed to follow',
  );
}

export function followOrg(slug) {
  return requestJson(
    `/api/orgs/${encodeURIComponent(slug)}/follow`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' } },
    'Failed to follow',
  );
}

export function muteTarget({ targetType, targetId, blogId }) {
  return requestJson(
    '/api/mutes',
    jsonPost({ targetType, targetId, blogId }),
    'Failed to mute',
  );
}

export async function reportBlog(blogId) {
  const result = await requestJson(
    `/api/blogs/${encodeURIComponent(blogId)}/report`,
    jsonPost({ reason: 'other', detail: 'Reported from reader' }),
    'Failed to report',
  );
  if (!result.ok) return result;
  return {
    ...result,
    already: Boolean(result.data?.already),
  };
}

export function toggleCoAuthorVisibility({ slugid, showOnProfile }) {
  return requestJson(
    '/api/blogs/invite',
    jsonPost({ slugid, showOnProfile }, 'PUT'),
    'Failed to update',
  );
}

export function showLess({ blogId, tags = [] }) {
  return requestJson(
    '/api/signals',
    jsonPost({ blogId, tags, type: 'show_less', weight: -2 }),
    'Failed to save preference',
  );
}

export function removeInterests(tags) {
  if (!tags?.length) return Promise.resolve({ ok: true, data: null });
  return requestJson(
    '/api/users/me/interests',
    jsonPost({ remove: tags }, 'PATCH'),
    'Failed to update interests',
  );
}

/**
 * Loads follow and co-author visibility state independently so a failure in
 * one endpoint never drops the remaining lookups.
 */
export async function fetchFollowMenuState({ authorUsername, orgSlug, blogId, userId, authorId }) {
  const next = {};
  const tasks = [];

  if (authorUsername) {
    tasks.push(
      requestJson(`/api/users/${encodeURIComponent(authorUsername)}/follow`, undefined, 'Failed to check follow state')
        .then((res) => {
          if (res.ok && res.data) {
            next.fAuthor = !!res.data.following;
            next.isSelf = !!res.data.self;
          }
        }),
    );
  }

  if (orgSlug) {
    tasks.push(
      requestJson(`/api/orgs/${encodeURIComponent(orgSlug)}/follow`, undefined, 'Failed to check publication follow state')
        .then((res) => {
          if (res.ok && res.data) {
            next.fOrg = !!res.data.following;
          }
        }),
    );
  }

  if (blogId && userId && userId !== authorId) {
    tasks.push(
      requestJson(`/api/blogs/invite?slugid=${encodeURIComponent(blogId)}`, undefined, 'Failed to check collaboration state')
        .then((res) => {
          if (res.ok && res.data) {
            const mine = (res.data.collaborators || []).find((c) => c.id === userId && c.status === 'accepted');
            next.coAuthorVisible = mine ? mine.show_on_profile !== 0 : null;
          }
        }),
    );
  }

  await Promise.all(tasks);
  return next;
}
