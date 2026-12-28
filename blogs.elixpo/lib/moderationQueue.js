// Server side of the CI moderation queue (see .github/workflows/content-moderation.yml).
//
// Publishing never waits on the safety model: it marks the post 'Pending'.
// The workflow pulls pending posts from GET /api/moderation/queue, scores them,
// opens a review issue for flagged ones, and posts the verdict back to
// POST /api/moderation/result. Both endpoints use the MODERATION_SECRET header
// the existing takedown/dismiss workflow already uses.

import { canPublishModeratedContent, classifyModerationScore } from './contentModeration.js';

export const MODERATION_PENDING = 'Pending';
export const MODERATION_UNAVAILABLE = 'Unavailable';
export const MAX_QUEUE_BATCH = 25;
export const DEFAULT_DAILY_BUDGET = 200;
// A failed model call is retried after this long, not on every run.
export const UNAVAILABLE_RETRY_SECONDS = 60 * 60;

export function isModerationRequestAuthorized(request, secret) {
  const provided = request.headers.get('x-moderation-secret') || '';
  return Boolean(secret) && provided.length === secret.length && timingSafeEqual(provided, secret);
}

function timingSafeEqual(a, b) {
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function budgetKey(now) {
  return `moderation:budget:${new Date(now * 1000).toISOString().slice(0, 10)}`;
}

export function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export async function readBudgetUsed(kv, now) {
  if (!kv) return 0;
  try {
    const used = await kv.get(budgetKey(now), 'json');
    return Number.isFinite(Number(used)) ? Number(used) : 0;
  } catch {
    return 0;
  }
}

export async function spendBudget(kv, now) {
  if (!kv) return;
  const used = await readBudgetUsed(kv, now);
  // Approximate under concurrency, which is fine: the workflow runs one job at a time.
  await kv.put(budgetKey(now), JSON.stringify(used + 1), { expirationTtl: 2 * 24 * 60 * 60 });
}

// Oldest first, so a backlog drains in publish order. Legacy posts with no
// moderation status are only included when a maintainer asks for a backfill.
export async function selectModerationQueue(db, { limit, now, backfill = false, blogId = null }) {
  const states = ["b.moderation_status = 'Pending'",
    `(b.moderation_status = 'Unavailable' AND COALESCE(b.moderation_evaluated_at, 0) < ?)`];
  const binds = [now - UNAVAILABLE_RETRY_SECONDS];
  if (backfill) states.push('b.moderation_status IS NULL');
  let where = `b.status IN ('published', 'unlisted', 'under_review') AND b.deleted_at IS NULL AND (${states.join(' OR ')})`;
  if (blogId) {
    where += ' AND b.id = ?';
    binds.push(blogId);
  }
  const rows = await db.prepare(`
    SELECT b.id, b.title, b.subtitle, b.content, b.cover_image_r2_key, b.secret, b.status,
           b.moderation_status, b.moderation_issue_number, b.updated_at,
           u.username AS author_username
    FROM blogs b JOIN users u ON u.id = b.author_id
    WHERE ${where}
    ORDER BY b.updated_at ASC
    LIMIT ?
  `).bind(...binds, limit).all();
  return rows?.results || [];
}

// Applies a verdict only if the post has not changed since it was queued; a
// newer edit leaves it Pending so the next run scores the current text.
// A very-high-risk published post is hidden (status under_review) until a
// maintainer labels the issue `dismiss` (restores) or `takedown` (deletes).
export async function applyModerationResult(db, { blogId, updatedAt, score, reason, evaluatedAt }) {
  const verdict = score == null ? null : classifyModerationScore(score);
  const status = verdict ? verdict.status : MODERATION_UNAVAILABLE;
  const hide = verdict ? !canPublishModeratedContent(verdict.status) : false;
  const result = await db.prepare(`
    UPDATE blogs SET
      moderation_score = ?, moderation_status = ?, moderation_reason = ?, moderation_evaluated_at = ?,
      status = CASE WHEN ? = 1 AND status = 'published' THEN 'under_review' ELSE status END
    WHERE id = ? AND updated_at = ?
  `).bind(
    verdict ? verdict.score : null, status, verdict ? String(reason || '').slice(0, 1000) : null, evaluatedAt,
    hide ? 1 : 0, blogId, updatedAt,
  ).run();
  const applied = Boolean(result?.meta?.changes);
  return { applied, status, hidden: applied && hide };
}

export async function recordModerationIssue(db, blogId, issueNumber) {
  const result = await db.prepare('UPDATE blogs SET moderation_issue_number = ? WHERE id = ?')
    .bind(issueNumber, blogId).run();
  return Boolean(result?.meta?.changes);
}
