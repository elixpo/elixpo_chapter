ALTER TABLE blogs ADD COLUMN scheduled_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_blogs_status_scheduled_at ON blogs(status, scheduled_at);
