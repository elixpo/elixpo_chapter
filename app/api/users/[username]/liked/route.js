export const runtime = 'edge';
import { NextResponse } from 'next/server';
import { parseLimit, parseOffset } from '../../../../../lib/pagination';

// GET — public: blogs this user liked
export async function GET(request, { params }) {
  const { username } = await params;
  const { searchParams } = new URL(request.url);
  const limit = parseLimit(searchParams.get('limit'), 20, 50);
  const offset = parseOffset(searchParams.get('offset'));

  try {
    const { getDB } = await import('../../../../../lib/cloudflare');
    const db = getDB();

    const user = await db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)').bind(username).first();
    if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 });

    const result = await db.prepare(`
      SELECT l.created_at as liked_at,
        b.id, b.slug, b.title, b.subtitle, b.cover_image_r2_key, b.page_emoji,
        b.read_time_minutes, b.published_at,
        u.username as author_username, u.display_name as author_name, u.avatar_url as author_avatar
      FROM likes l
      JOIN blogs b ON b.id = l.blog_id AND b.status = 'published' AND b.secret = 0 AND b.deleted_at IS NULL
      JOIN users u ON u.id = b.author_id
      LEFT JOIN orgs o ON ('org:' || o.id) = b.published_as
      WHERE l.user_id = ?
        AND (o.id IS NULL OR LOWER(COALESCE(o.visibility, 'public')) != 'private')
      ORDER BY l.created_at DESC
      LIMIT ? OFFSET ?
    `).bind(user.id, limit, offset).all();

    return NextResponse.json({ blogs: result?.results || [] });
  } catch {
    return NextResponse.json({ blogs: [] });
  }
}
