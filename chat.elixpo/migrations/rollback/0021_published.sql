DROP TABLE IF EXISTS publish_reports;
DROP TABLE IF EXISTS published;

-- Diagrams and components are kept as code.
CREATE TABLE artifacts_old (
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
INSERT INTO artifacts_old (id, user_id, conversation_id, title, kind, language, version, created_at, updated_at)
SELECT id, user_id, conversation_id, title,
       CASE WHEN kind IN ('mermaid','react') THEN 'code' ELSE kind END,
       CASE kind WHEN 'mermaid' THEN 'mermaid' WHEN 'react' THEN 'jsx' ELSE language END,
       version, created_at, updated_at
  FROM artifacts;

CREATE TABLE artifact_versions_old (
  artifact_id TEXT NOT NULL REFERENCES artifacts_old(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  content     TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, version)
);
INSERT INTO artifact_versions_old (artifact_id, version, content, created_at)
SELECT artifact_id, version, content, created_at FROM artifact_versions;

DROP TABLE artifact_versions;
DROP TABLE artifacts;
ALTER TABLE artifacts_old RENAME TO artifacts;
ALTER TABLE artifact_versions_old RENAME TO artifact_versions;
CREATE INDEX idx_artifacts_conversation ON artifacts(conversation_id);
CREATE INDEX idx_artifacts_user ON artifacts(user_id, updated_at DESC);
