const INTERACTIVE_BLOG_SQL = `
  SELECT b.id, b.author_id, b.title, b.secret, b.allow_comments
  FROM blogs b
  LEFT JOIN orgs o ON ('org:' || o.id) = b.published_as
  WHERE b.id = ?
    AND b.status IN ('published', 'unlisted')
    AND b.deleted_at IS NULL
    AND (
      b.published_as IS NULL OR b.published_as = 'personal'
      OR o.id IS NULL
      OR LOWER(COALESCE(o.visibility, 'public')) != 'private'
      OR o.owner_id = ?
      OR EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = o.id AND m.user_id = ?)
    )
`;

export async function getInteractiveBlog(db, blogId, viewerId = null) {
  if (!blogId) return null;
  return db.prepare(INTERACTIVE_BLOG_SQL).bind(blogId, viewerId, viewerId).first();
}
