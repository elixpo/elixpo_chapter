import { snapshotVersion } from './blogVersions';
import { recordActivationMilestone } from './activation';
import { invalidateBlogLifecycleCaches } from './api/v1/blogCache';
import { getBlogCanonicalPath } from './blogUrl';
import { notifySearchDiscovery } from './searchDiscovery';
import { notifyPendingBlogCollaborators } from './blogInviteNotifications';
import { dispatchModerationCheck } from './github';

export const MIN_SCHEDULE_LEAD_SECONDS = 5 * 60;
export const MAX_SCHEDULE_HORIZON_SECONDS = 365 * 24 * 60 * 60;
export const SCHEDULED_POSTS_CRON_LIMIT = 50;

const NUMERIC_TIMESTAMP = /^-?\d+(?:\.\d+)?$/;
const INACTIVE_ACCOUNT_STATUSES = new Set(['disabled', 'removed']);

export function parseScheduledAt(value, now = Math.floor(Date.now() / 1000)) {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return { ok: false, error: 'Scheduled time is required.' };
  }

  let timestampSeconds;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { ok: false, error: 'Scheduled time must be a valid date.' };
    }
    timestampSeconds = Math.floor(Math.abs(value) >= 1e11 ? value / 1000 : value);
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return { ok: false, error: 'Scheduled time is required.' };
    if (NUMERIC_TIMESTAMP.test(text)) {
      const numeric = Number(text);
      if (!Number.isFinite(numeric)) return { ok: false, error: 'Scheduled time must be a valid date.' };
      timestampSeconds = Math.floor(Math.abs(numeric) >= 1e11 ? numeric / 1000 : numeric);
    } else {
      const ms = Date.parse(text);
      if (!Number.isFinite(ms)) {
        return { ok: false, error: 'Scheduled time must be a valid date.' };
      }
      timestampSeconds = Math.floor(ms / 1000);
    }
  } else {
    return { ok: false, error: 'Scheduled time must be a valid date.' };
  }

  if (!Number.isFinite(timestampSeconds)) {
    return { ok: false, error: 'Scheduled time must be a valid date.' };
  }
  if (timestampSeconds < now + MIN_SCHEDULE_LEAD_SECONDS) {
    return { ok: false, error: 'Scheduled time must be at least 5 minutes in the future.' };
  }
  if (timestampSeconds > now + MAX_SCHEDULE_HORIZON_SECONDS) {
    return { ok: false, error: 'Scheduled time must be within one year from now.' };
  }
  return { ok: true, scheduledAt: timestampSeconds };
}

async function runPostPublishSideEffects(db, blogId, { actorId, now } = {}) {
  const blog = await db.prepare('SELECT id, author_id, title, slug, content FROM blogs WHERE id = ?').bind(blogId).first();
  if (!blog) return;

  const effectiveActorId = actorId || blog.author_id;
  let author = null;
  try {
    author = await db.prepare('SELECT username, timezone FROM users WHERE id = ?').bind(blog.author_id).first();
  } catch {}

  try {
    if (blog.content) {
      await snapshotVersion(db, blogId, blog.content, { label: 'published', userId: effectiveActorId });
    }
  } catch {}

  try {
    await recordActivationMilestone(db, blog.author_id, 'first_publication');
  } catch {}

  let canonicalPath = null;
  try {
    canonicalPath = await getBlogCanonicalPath(db, blogId);
  } catch {}

  try {
    await invalidateBlogLifecycleCaches(blogId, author);
  } catch {}

  if (canonicalPath) {
    try {
      notifySearchDiscovery(`https://blogs.elixpo.com${canonicalPath}`);
    } catch {}
  }

  try {
    await notifyPendingBlogCollaborators(db, blogId, effectiveActorId);
  } catch {}

  try {
    const work = dispatchModerationCheck(blogId).catch((error) => {
      console.error('Moderation dispatch failed (the schedule will pick it up):', error?.message || error);
    });
    try {
      const { getRequestContext } = await import('@cloudflare/next-on-pages');
      getRequestContext().ctx.waitUntil(work);
    } catch {
      await work;
    }
  } catch {}
}

export async function publishScheduledBlog(db, blogId, { now = Math.floor(Date.now() / 1000), actorId = null } = {}) {
  if (!db || !blogId) return { published: false, id: blogId || null };

  const claim = await db.prepare(`
    UPDATE blogs
    SET status = 'published', scheduled_at = NULL, published_at = ?, updated_at = ?,
        moderation_score = NULL, moderation_status = 'Pending', moderation_reason = NULL, moderation_evaluated_at = NULL
    WHERE id = ? AND status = 'scheduled' AND deleted_at IS NULL
  `).bind(now, now, blogId).run();

  if (!claim?.meta?.changes) return { published: false, id: blogId };

  await runPostPublishSideEffects(db, blogId, { actorId, now });
  return { published: true, id: blogId };
}

export async function publishDueScheduledPosts(db, { now = Math.floor(Date.now() / 1000), limit = SCHEDULED_POSTS_CRON_LIMIT } = {}) {
  const numericLimit = Number(limit);
  const safeLimit = Number.isFinite(numericLimit)
    ? Math.min(200, Math.max(1, Math.floor(numericLimit)))
    : SCHEDULED_POSTS_CRON_LIMIT;

  const due = await db.prepare(`
    SELECT b.id, u.account_status
    FROM blogs b
    JOIN users u ON u.id = b.author_id
    WHERE b.status = 'scheduled' AND b.scheduled_at <= ? AND b.deleted_at IS NULL
    ORDER BY b.scheduled_at ASC, b.id ASC
    LIMIT ?
  `).bind(now, safeLimit).all();

  const ids = [];
  let skipped = 0;
  for (const row of due?.results || []) {
    const accountStatus = String(row.account_status || 'active').toLowerCase();
    if (INACTIVE_ACCOUNT_STATUSES.has(accountStatus)) {
      skipped += 1;
      continue;
    }
    const result = await publishScheduledBlog(db, row.id, { now });
    if (result.published) ids.push(row.id);
  }

  return { published: ids.length, ids, skipped };
}
