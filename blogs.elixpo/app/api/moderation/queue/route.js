export const runtime = 'edge';
import { NextResponse } from 'next/server';

// Pending posts for the content-moderation workflow, capped by the per-run
// limit and what is left of today's budget. Auth: x-moderation-secret.
//
// GET ?limit=10&budget=200[&backfill=1][&blogId=...]
export async function GET(request) {
  const {
    DEFAULT_DAILY_BUDGET, MAX_QUEUE_BATCH, clampInt, isModerationRequestAuthorized,
    readBudgetUsed, selectModerationQueue,
  } = await import('../../../../lib/moderationQueue');
  if (!isModerationRequestAuthorized(request, process.env.MODERATION_SECRET || '')) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const params = new URL(request.url).searchParams;
  const perRun = clampInt(params.get('limit'), 10, 1, MAX_QUEUE_BATCH);
  const daily = clampInt(params.get('budget'), DEFAULT_DAILY_BUDGET, 0, 10_000);
  const backfill = params.get('backfill') === '1';
  const blogId = params.get('blogId') || null;

  try {
    const { getDB, getKV } = await import('../../../../lib/cloudflare');
    const db = getDB();
    const now = Math.floor(Date.now() / 1000);
    const used = await readBudgetUsed(getKV(), now);
    const remaining = Math.max(0, daily - used);
    const budget = { used, limit: daily, remaining };
    const limit = Math.min(perRun, remaining);
    if (limit === 0) return NextResponse.json({ budget, posts: [] });

    const rows = await selectModerationQueue(db, { limit, now, backfill, blogId });
    const { decompressBlogContent } = await import('../../../../lib/compress');
    const { getBlogCanonicalPath } = await import('../../../../lib/blogUrl');
    const origin = (process.env.NEXT_PUBLIC_URL || new URL(request.url).origin).replace(/\/+$/, '');
    const posts = [];
    for (const row of rows) {
      let content = null;
      try { content = decompressBlogContent(row.content); } catch { content = null; }
      posts.push({
        id: row.id,
        title: row.title || '',
        subtitle: row.subtitle || '',
        content,
        coverUrl: row.cover_image_r2_key || '',
        url: `${origin}${await getBlogCanonicalPath(db, row.id)}`,
        // Secret posts are anonymous: the review issue must not name the author.
        author: row.secret ? null : row.author_username,
        secret: Boolean(row.secret),
        status: row.status,
        previousStatus: row.moderation_status,
        issueNumber: row.moderation_issue_number || null,
        updatedAt: row.updated_at,
      });
    }
    return NextResponse.json({ budget, posts });
  } catch (error) {
    console.error('Moderation queue error:', error?.message || error);
    return NextResponse.json({ error: 'Failed to load moderation queue' }, { status: 500 });
  }
}
