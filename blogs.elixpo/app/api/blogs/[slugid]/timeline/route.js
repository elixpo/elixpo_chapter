export const runtime = 'edge';

import { NextResponse } from 'next/server';
import { getSession } from '../../../../../lib/auth';
import { decompressBlogContent } from '../../../../../lib/compress';

function presentRevision(row) {
  let content = [];
  try {
    const parsed = decompressBlogContent(row.content);
    if (Array.isArray(parsed)) content = parsed;
  } catch {}
  return {
    id: row.id,
    created_at: row.created_at,
    content,
  };
}

// A private-organization post keeps its public revision history behind the
// same membership rule as its subpages: owner and org members only.
async function canReadRevisionHistory(db, blog) {
  if (typeof blog.published_as !== 'string' || !blog.published_as.startsWith('org:')) {
    return true;
  }
  const org = await db.prepare('SELECT id, owner_id, visibility FROM orgs WHERE id = ?')
    .bind(blog.published_as.slice(4))
    .first();
  if (!org || String(org.visibility || 'public').toLowerCase() !== 'private') return true;

  const session = await getSession().catch(() => null);
  const viewerId = session?.userId;
  if (!viewerId) return false;
  if (org.owner_id === viewerId) return true;
  const member = await db.prepare('SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?')
    .bind(org.id, viewerId)
    .first();
  return Boolean(member);
}

export async function GET(request, { params }) {
  const { slugid } = await params;

  try {
    const { getDB } = await import('../../../../../lib/cloudflare');
    const db = getDB();
    const blog = await db.prepare(`
      SELECT id, published_as FROM blogs
      WHERE id = ? AND status IN ('published', 'unlisted')
        AND secret = 0 AND COALESCE(member_only, 0) = 0 AND deleted_at IS NULL
    `).bind(slugid).first();
    if (!blog) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    if (!(await canReadRevisionHistory(db, blog))) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }

    const versionId = new URL(request.url).searchParams.get('version');
    if (!versionId) {
      const rows = await db.prepare(`
        SELECT id, created_at FROM blog_versions WHERE blog_id = ?
        ORDER BY created_at DESC, id DESC LIMIT 30
      `).bind(slugid).all();
      return NextResponse.json({
        versions: (rows?.results || []).reverse(),
      });
    }

    const revision = await db.prepare(`
      SELECT id, content, created_at FROM blog_versions WHERE id = ? AND blog_id = ?
    `).bind(versionId, slugid).first();
    if (!revision) return NextResponse.json({ error: 'Not found' }, { status: 404 });

    return NextResponse.json({
      revision: presentRevision(revision),
    });
  } catch (error) {
    console.error('Public revision timeline error:', error?.message || error);
    return NextResponse.json({ error: 'Revision history is unavailable' }, { status: 500 });
  }
}
