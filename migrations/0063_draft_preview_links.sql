CREATE TABLE blog_preview_links (
  id TEXT PRIMARY KEY,
  blog_id TEXT NOT NULL REFERENCES blogs(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  view_count INTEGER NOT NULL DEFAULT 0,
  last_viewed_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX idx_blog_preview_links_blog_created
  ON blog_preview_links(blog_id, created_at DESC);

CREATE INDEX idx_blog_preview_links_expires_at
  ON blog_preview_links(expires_at);

CREATE INDEX idx_blog_preview_links_created_by
  ON blog_preview_links(created_by);
