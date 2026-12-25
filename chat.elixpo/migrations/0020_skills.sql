-- Skills people wrote, uploaded or imported. Built-in ones live in the code.
CREATE TABLE skills (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  name          TEXT NOT NULL,
  description   TEXT NOT NULL,
  source        TEXT NOT NULL CHECK (source IN ('written','upload','github','chat')),
  source_url    TEXT,
  source_commit TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (user_id, name)
);

CREATE TABLE skill_files (
  skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  path     TEXT NOT NULL,
  content  TEXT NOT NULL,
  PRIMARY KEY (skill_id, path)
);

-- Where a skill is on. No project means every chat. skill_id is not a foreign
-- key because it can also name a built-in skill.
CREATE TABLE skill_switches (
  user_id    TEXT NOT NULL,
  skill_id   TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_skill_switches ON skill_switches(user_id, skill_id, IFNULL(project_id, ''));
CREATE INDEX idx_skill_switches_project ON skill_switches(project_id);
