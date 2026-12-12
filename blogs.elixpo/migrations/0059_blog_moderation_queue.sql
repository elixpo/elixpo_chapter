-- Moderation runs in CI after publish instead of inside the publish request.
-- Publishing marks a post 'Pending'; the content-moderation workflow drains
-- the queue and records the GitHub issue it opened for a flagged post.
ALTER TABLE blogs ADD COLUMN moderation_issue_number INTEGER;
CREATE INDEX IF NOT EXISTS idx_blogs_moderation_queue ON blogs(moderation_status, updated_at);
