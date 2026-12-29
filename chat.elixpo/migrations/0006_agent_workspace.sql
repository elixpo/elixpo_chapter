-- Projects group conversations, instructions and reference files.
CREATE TABLE projects (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  name         TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX idx_projects_user ON projects(user_id, updated_at DESC);

ALTER TABLE conversations ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE conversations ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_conv_project ON conversations(project_id, updated_at DESC);

-- Carry existing pins over; conversation_pins is no longer written.
UPDATE conversations SET is_pinned = 1
 WHERE id IN (SELECT conversation_id FROM conversation_pins);

-- parts: ordered JSON of what the turn showed (text, tool calls, media).
ALTER TABLE messages ADD COLUMN parts TEXT;
ALTER TABLE messages ADD COLUMN status TEXT NOT NULL DEFAULT 'complete';

-- One row per agent turn, for limits, cost and debugging.
CREATE TABLE runs (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL,
  pack            TEXT NOT NULL,
  model           TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('running','completed','cancelled','failed')),
  steps           INTEGER NOT NULL DEFAULT 0,
  tool_calls      INTEGER NOT NULL DEFAULT 0,
  input_tokens    INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL DEFAULT 0,
  error           TEXT,
  started_at      INTEGER NOT NULL,
  finished_at     INTEGER
);
CREATE INDEX idx_runs_conversation ON runs(conversation_id, started_at DESC);
CREATE INDEX idx_runs_user ON runs(user_id, started_at DESC);

-- Every upload and every generated image, video or audio file.
-- Replaces image_generations here and creations in art.elixpo.
CREATE TABLE assets (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  project_id      TEXT REFERENCES projects(id) ON DELETE SET NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('image','video','audio','file')),
  origin          TEXT NOT NULL CHECK (origin IN ('upload','generated')),
  name            TEXT NOT NULL,
  mime            TEXT NOT NULL,
  size            INTEGER NOT NULL DEFAULT 0,
  r2_key          TEXT NOT NULL,
  prompt          TEXT,
  model           TEXT,
  params          TEXT,
  text_content    TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX idx_assets_user ON assets(user_id, created_at DESC);
CREATE INDEX idx_assets_project ON assets(project_id);
CREATE INDEX idx_assets_conversation ON assets(conversation_id);

-- Artifacts: documents, code and small apps the agent writes and revises.
CREATE TABLE artifacts (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('html','markdown','code','svg')),
  language        TEXT,
  version         INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX idx_artifacts_conversation ON artifacts(conversation_id);
CREATE INDEX idx_artifacts_user ON artifacts(user_id, updated_at DESC);

CREATE TABLE artifact_versions (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  content     TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, version)
);

-- Facts the user asked the agent to keep across conversations.
CREATE TABLE memories (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  content    TEXT NOT NULL,
  source     TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('agent','user')),
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_memories_user ON memories(user_id, created_at DESC);

-- Full-text search over messages. It stores its own copy keyed by message_id,
-- because messages has a TEXT primary key and its rowids are not stable.
CREATE VIRTUAL TABLE message_search USING fts5(
  content, message_id UNINDEXED, conversation_id UNINDEXED, user_id UNINDEXED
);
INSERT INTO message_search (content, message_id, conversation_id, user_id)
SELECT m.content, m.id, m.conversation_id, c.user_id
  FROM messages m JOIN conversations c ON c.id = m.conversation_id;

CREATE TRIGGER messages_search_insert AFTER INSERT ON messages BEGIN
  INSERT INTO message_search (content, message_id, conversation_id, user_id)
  VALUES (new.content, new.id, new.conversation_id,
          (SELECT user_id FROM conversations WHERE id = new.conversation_id));
END;
CREATE TRIGGER messages_search_update AFTER UPDATE OF content ON messages BEGIN
  UPDATE message_search SET content = new.content WHERE message_id = new.id;
END;
CREATE TRIGGER messages_search_delete AFTER DELETE ON messages BEGIN
  DELETE FROM message_search WHERE message_id = old.id;
END;
