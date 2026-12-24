-- Apps a person has connected. `secret` is AES-GCM encrypted by the app.
CREATE TABLE connectors (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL CHECK (kind IN ('blogs', 'sketch', 'mcp')),
  name               TEXT NOT NULL,
  address            TEXT NOT NULL,
  secret             TEXT NOT NULL,
  tools              TEXT NOT NULL DEFAULT '[]',  -- JSON, as the server described them when it was connected
  enabled            INTEGER NOT NULL DEFAULT 1,
  refresh_lock_until INTEGER NOT NULL DEFAULT 0,
  created_at         INTEGER NOT NULL,
  UNIQUE (user_id, kind, address)
);

-- Questions put to a person before a tool changes something.
CREATE TABLE approvals (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  tool            TEXT NOT NULL,
  answer          TEXT CHECK (answer IN ('once', 'always', 'no')),
  can_always      INTEGER NOT NULL,
  created_at      INTEGER NOT NULL
);
CREATE INDEX idx_approvals_chat ON approvals(conversation_id, tool);
