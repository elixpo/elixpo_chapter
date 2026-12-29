export const runtime = 'edge';
export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { getSession } from '../../../../../../lib/auth';
import { getDB } from '../../../../../../lib/cloudflare';
import { canEditBlog } from '../../../../../../lib/permissions';
import { revokePreviewLink } from '../../../../../../lib/draftPreview';

export async function DELETE(request, { params }) {
  const session = await getSession();
  if (!session?.userId) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  const { slugid, linkId } = await params;

  try {
    const db = getDB();
    const blog = await db.prepare(
      'SELECT id FROM blogs WHERE id = ? AND deleted_at IS NULL',
    ).bind(slugid).first();
    if (!blog) return NextResponse.json({ error: 'Blog not found' }, { status: 404 });

    const perm = await canEditBlog(db, slugid, session.userId);
    if (!perm.ok) return NextResponse.json({ error: 'Not authorized' }, { status: 403 });

    const result = await revokePreviewLink(db, {
      blogId: slugid,
      linkId,
      now: Math.floor(Date.now() / 1000),
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
    }

    return NextResponse.json(
      { ok: true, id: result.id, revokedAt: result.revokedAt },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    console.error('[preview-links] revoke failed:', err?.message || err);
    return NextResponse.json({ error: 'Failed to revoke preview link' }, { status: 500 });
  }
}
