export const runtime = 'edge';
export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { getSession } from '../../../../../lib/auth';
import { getDB } from '../../../../../lib/cloudflare';
import { canEditBlog } from '../../../../../lib/permissions';
import { getBlogCanonicalPath } from '../../../../../lib/blogUrl';
import {
  createPreviewLink,
  DEFAULT_EXPIRY_HOURS,
  listPreviewLinks,
  MAX_ACTIVE_LINKS_PER_BLOG,
  MAX_EXPIRY_HOURS,
  parseExpiresInHours,
} from '../../../../../lib/draftPreview';

async function loadEditableBlog(db, slugid, userId) {
  const blog = await db.prepare(
    'SELECT id, author_id, status FROM blogs WHERE id = ? AND deleted_at IS NULL',
  ).bind(slugid).first();
  if (!blog) return { error: NextResponse.json({ error: 'Blog not found' }, { status: 404 }) };
  const perm = await canEditBlog(db, slugid, userId);
  if (!perm.ok) {
    return { error: NextResponse.json({ error: 'Not authorized' }, { status: 403 }) };
  }
  return { blog };
}

export async function GET(request, { params }) {
  const session = await getSession();
  if (!session?.userId) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  const { slugid } = await params;

  try {
    const db = getDB();
    const { blog, error } = await loadEditableBlog(db, slugid, session.userId);
    if (error) return error;

    const now = Math.floor(Date.now() / 1000);
    const links = await listPreviewLinks(db, { blogId: blog.id, now });
    const publicPath = blog.status === 'published' || blog.status === 'unlisted'
      ? await getBlogCanonicalPath(db, blog.id)
      : null;

    return NextResponse.json({
      links,
      maxActiveLinks: MAX_ACTIVE_LINKS_PER_BLOG,
      defaultExpiresInHours: DEFAULT_EXPIRY_HOURS,
      maxExpiresInHours: MAX_EXPIRY_HOURS,
      publicPath,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('[preview-links] list failed:', err?.message || err);
    return NextResponse.json({ error: 'Failed to load preview links' }, { status: 500 });
  }
}

export async function POST(request, { params }) {
  const session = await getSession();
  if (!session?.userId) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  const { slugid } = await params;
  const body = await request.json().catch(() => ({}));

  try {
    const db = getDB();
    const { error } = await loadEditableBlog(db, slugid, session.userId);
    if (error) return error;

    const parsed = parseExpiresInHours(body?.expiresInHours);
    if (!parsed.ok) {
      return NextResponse.json(
        { error: `expiresInHours must be an integer between 1 and ${MAX_EXPIRY_HOURS}` },
        { status: 400 },
      );
    }

    const now = Math.floor(Date.now() / 1000);
    const result = await createPreviewLink(db, {
      blogId: slugid,
      userId: session.userId,
      expiresInHours: parsed.hours,
      now,
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
    }

    const origin = new URL(request.url).origin;
    return NextResponse.json({
      ok: true,
      link: result.link,
      token: result.token,
      path: result.path,
      url: `${origin}${result.path}`,
    }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('[preview-links] create failed:', err?.message || err);
    return NextResponse.json({ error: 'Failed to create preview link' }, { status: 500 });
  }
}
