export const runtime = 'edge';
export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { getSession } from '../../../../../lib/auth';
import { getDB } from '../../../../../lib/cloudflare';
import { invalidateBlogLifecycleCaches } from '../../../../../lib/api/v1/blogCache';
import { getBlogCanonicalPath } from '../../../../../lib/blogUrl';
import { notifySearchDiscovery } from '../../../../../lib/searchDiscovery';
import { publishScheduledBlog } from '../../../../../lib/scheduledPosts';
import { isModerationHeld, MODERATION_HOLD_MESSAGE } from '../../../../../lib/moderationHold';

const ACTION_STATUS = { unlist: 'unlisted', archive: 'archived' };

export async function PATCH(request, { params }) {
  const session = await getSession();
  if (!session?.userId) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  const { slugid } = await params;
  const { action } = await request.json().catch(() => ({}));
  const isScheduledAction = action === 'publish' || action === 'unschedule';
  const status = ACTION_STATUS[action];
  if (!status && !isScheduledAction) return NextResponse.json({ error: 'Invalid action' }, { status: 400 });

  try {
    const db = getDB();
    const blog = await db.prepare(`
      SELECT b.id, b.author_id, b.status, u.username, u.timezone
      FROM blogs b JOIN users u ON u.id = b.author_id
      WHERE b.id = ? AND b.deleted_at IS NULL
    `).bind(slugid).first();
    if (!blog) return NextResponse.json({ error: 'Blog not found' }, { status: 404 });
    if (blog.author_id !== session.userId) {
      return NextResponse.json({ error: 'Only the blog owner can change its publication state' }, { status: 403 });
    }
    if (isModerationHeld(blog)) {
      return NextResponse.json({ error: MODERATION_HOLD_MESSAGE }, { status: 409 });
    }
    const now = Math.floor(Date.now() / 1000);

    if (action === 'publish') {
      const result = await publishScheduledBlog(db, slugid, { now, actorId: session.userId });
      if (!result.published) {
        return NextResponse.json({ error: 'Post is not scheduled' }, { status: 409 });
      }
      return NextResponse.json({ ok: true, id: slugid, status: 'published' });
    }

    if (action === 'unschedule') {
      const updated = await db.prepare(
        "UPDATE blogs SET status = 'draft', scheduled_at = NULL, updated_at = ? WHERE id = ? AND status = 'scheduled'",
      ).bind(now, slugid).run();
      if (!updated?.meta?.changes) {
        return NextResponse.json({ error: 'Post is not scheduled' }, { status: 409 });
      }
      await invalidateBlogLifecycleCaches(slugid, blog);
      return NextResponse.json({ ok: true, id: slugid, status: 'draft' });
    }

    const publicUrl = `https://blogs.elixpo.com${await getBlogCanonicalPath(db, slugid)}`;
    await db.prepare('UPDATE blogs SET status = ?, scheduled_at = NULL, updated_at = ? WHERE id = ?').bind(status, now, slugid).run();
    await invalidateBlogLifecycleCaches(slugid, blog);
    notifySearchDiscovery(publicUrl);
    return NextResponse.json({ ok: true, id: slugid, status });
  } catch (error) {
    console.error('[blogs/manage] update failed:', error?.message || error);
    return NextResponse.json({ error: 'The blog could not be updated' }, { status: 500 });
  }
}
