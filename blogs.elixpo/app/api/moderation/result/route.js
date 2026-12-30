export const runtime = 'edge';
import { NextResponse } from 'next/server';

// Verdicts from the content-moderation workflow. Auth: x-moderation-secret.
//
// { blogId, updatedAt, score|null, reason, evaluatedAt }  — record a verdict
//   (score null = the model call failed; retried after an hour)
// { blogId, issueNumber }                                 — remember the review issue
export async function POST(request) {
  const {
    applyModerationResult, isModerationRequestAuthorized, recordModerationIssue, spendBudget,
  } = await import('../../../../lib/moderationQueue');
  if (!isModerationRequestAuthorized(request, process.env.MODERATION_SECRET || '')) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body = {};
  try { body = await request.json(); } catch {}
  const blogId = typeof body.blogId === 'string' ? body.blogId : '';
  if (!blogId) return NextResponse.json({ error: 'Missing blogId' }, { status: 400 });

  try {
    const { getDB, getKV } = await import('../../../../lib/cloudflare');
    const db = getDB();

    if (body.issueNumber !== undefined) {
      const issueNumber = Number.parseInt(body.issueNumber, 10);
      if (!Number.isInteger(issueNumber) || issueNumber < 1) {
        return NextResponse.json({ error: 'Invalid issueNumber' }, { status: 400 });
      }
      const ok = await recordModerationIssue(db, blogId, issueNumber);
      return NextResponse.json({ ok }, { status: ok ? 200 : 404 });
    }

    const updatedAt = Number(body.updatedAt);
    if (!Number.isFinite(updatedAt)) return NextResponse.json({ error: 'Missing updatedAt' }, { status: 400 });
    const now = Math.floor(Date.now() / 1000);
    const score = body.score === null || body.score === undefined ? null : Number(body.score);
    const evaluatedAt = Number.isFinite(Number(body.evaluatedAt)) ? Number(body.evaluatedAt) : now;

    // The model was called whether or not the post changed meanwhile.
    await spendBudget(getKV(), now);
    const outcome = await applyModerationResult(db, {
      blogId, updatedAt, score: Number.isFinite(score) ? score : null, reason: body.reason, evaluatedAt,
    });

    if (outcome.hidden) {
      try {
        const { invalidateBlogLifecycleCaches } = await import('../../../../lib/api/v1/blogCache');
        await invalidateBlogLifecycleCaches(blogId);
      } catch {}
      try {
        const { getBlogCanonicalPath } = await import('../../../../lib/blogUrl');
        const { notifySearchDiscovery } = await import('../../../../lib/searchDiscovery');
        notifySearchDiscovery(`https://blogs.elixpo.com${await getBlogCanonicalPath(db, blogId)}`);
      } catch {}
    }
    return NextResponse.json({ ok: true, ...outcome });
  } catch (error) {
    console.error('Moderation result error:', error?.message || error);
    return NextResponse.json({ error: 'Failed to record moderation result' }, { status: 500 });
  }
}
