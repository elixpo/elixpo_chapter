-- Server-side sessions. The browser holds a random token; only its SHA-256 is
-- stored here, and Accounts tokens never reach the browser.
CREATE TABLE auth_sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX idx_auth_sessions_user ON auth_sessions(user_id);
CREATE INDEX idx_auth_sessions_expiry ON auth_sessions(expires_at);

ALTER TABLE users ADD COLUMN custom_instructions TEXT;
ALTER TABLE users ADD COLUMN memory_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN email_notifications INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN welcomed_at INTEGER;
