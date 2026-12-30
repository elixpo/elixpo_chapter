const INTERACTIVE_BLOG_SQL =
  "SELECT id, author_id, title FROM blogs WHERE id = ? AND status IN ('published', 'unlisted') AND deleted_at IS NULL";

export async function getInteractiveBlog(db, blogId) {
  if (!blogId) return null;
  return db.prepare(INTERACTIVE_BLOG_SQL).bind(blogId).first();
}
