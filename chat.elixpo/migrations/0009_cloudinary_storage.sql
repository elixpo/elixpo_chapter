-- Media lives in Cloudinary: Elixpo's account, or the person's own when they
-- connect one. Text files are kept in assets.text_content and stored nowhere else.
ALTER TABLE assets RENAME COLUMN r2_key TO storage_key;
ALTER TABLE assets ADD COLUMN storage TEXT NOT NULL DEFAULT 'platform' CHECK (storage IN ('inline','platform','personal'));
-- The Cloudinary cloud that holds the file, so it stays readable after a reconnect.
ALTER TABLE assets ADD COLUMN cloud_name TEXT;

-- One connected Cloudinary per person. Tokens are AES-GCM encrypted by the app.
CREATE TABLE cloudinary_connections (
  user_id                  TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  cloud_name               TEXT NOT NULL,
  enabled                  INTEGER NOT NULL DEFAULT 1,
  access_token_encrypted   TEXT NOT NULL,
  refresh_token_encrypted  TEXT NOT NULL,
  access_token_expires_at  INTEGER NOT NULL,
  refresh_lock_until       INTEGER NOT NULL DEFAULT 0,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL
);
