-- Adds diagrams and React components to the artifact kinds. SQLite cannot change
-- a CHECK, so both tables are copied. Versions move first: dropping artifacts
-- while they still point to it would delete them.
CREATE TABLE artifacts_new (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('html','markdown','code','svg','mermaid','react')),
  language        TEXT,
  version         INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
INSERT INTO artifacts_new (id, user_id, conversation_id, title, kind, language, version, created_at, updated_at)
SELECT id, user_id, conversation_id, title, kind, language, version, created_at, updated_at FROM artifacts;

CREATE TABLE artifact_versions_new (
  artifact_id TEXT NOT NULL REFERENCES artifacts_new(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  content     TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, version)
);
INSERT INTO artifact_versions_new (artifact_id, version, content, created_at)
SELECT artifact_id, version, content, created_at FROM artifact_versions;

DROP TABLE artifact_versions;
DROP TABLE artifacts;
-- Renaming also changes the reference in artifact_versions_new.
ALTER TABLE artifacts_new RENAME TO artifacts;
ALTER TABLE artifact_versions_new RENAME TO artifact_versions;
CREATE INDEX idx_artifacts_conversation ON artifacts(conversation_id);
CREATE INDEX idx_artifacts_user ON artifacts(user_id, updated_at DESC);

-- One public copy of an artifact: a chosen version under its own address.
-- Unpublishing deletes the row. A row that was taken down stays, so the same
-- artifact cannot be published again.
CREATE TABLE published (
  slug          TEXT PRIMARY KEY,
  artifact_id   TEXT NOT NULL UNIQUE REFERENCES artifacts(id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL,
  version       INTEGER NOT NULL,
  title         TEXT NOT NULL,
  indexed       INTEGER NOT NULL DEFAULT 0,
  views         INTEGER NOT NULL DEFAULT 0,
  taken_down_at  INTEGER,
  taken_down_for TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX idx_published_user ON published(user_id, updated_at DESC);

-- Reports from visitors. Nothing about the visitor is kept.
CREATE TABLE publish_reports (
  id         TEXT PRIMARY KEY,
  slug       TEXT NOT NULL,
  title      TEXT NOT NULL,
  reason     TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  closed_at  INTEGER
);
CREATE INDEX idx_publish_reports_open ON publish_reports(closed_at, created_at);
