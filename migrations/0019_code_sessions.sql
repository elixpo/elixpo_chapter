-- Code sessions: Crumb working on a repository in a sandbox.
CREATE TABLE code_sessions (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  title           TEXT NOT NULL,
  source          TEXT NOT NULL CHECK (source IN ('github', 'zip', 'empty')),
  repo            TEXT,                       -- owner/name
  private         INTEGER NOT NULL DEFAULT 0,
  branch          TEXT,                       -- where it started
  base_sha        TEXT,                       -- the commit on GitHub it started from
  local_base      TEXT,                       -- the same point in the sandbox's own repository
  pack            TEXT NOT NULL,
  model           TEXT NOT NULL DEFAULT '',
  state           TEXT NOT NULL CHECK (state IN ('new', 'ready', 'ended')),
  crumb_session   TEXT,
  files           TEXT NOT NULL DEFAULT '[]', -- JSON list of changed files
  patch           TEXT NOT NULL DEFAULT '',
  patch_cut       INTEGER NOT NULL DEFAULT 0,
  pushed_branch   TEXT,
  pushed_sha      TEXT,
  pushed_tree     TEXT,                       -- the files as they were pushed last
  pull_url        TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX idx_code_sessions_user ON code_sessions(user_id, updated_at DESC);

-- One request and everything Crumb did for it. Its events live in a file in the
-- sandbox; `parts` is the result of the first `read_to` bytes of that file.
CREATE TABLE code_turns (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  user_id      TEXT NOT NULL,
  request      TEXT NOT NULL,
  model        TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('queued', 'starting', 'running', 'finishing', 'done')),
  finish       TEXT CHECK (finish IN ('completed', 'cancelled', 'limit', 'failed')),
  error        TEXT,
  parts        TEXT NOT NULL DEFAULT '[]',
  read_to      INTEGER NOT NULL DEFAULT 0,
  outcome      TEXT NOT NULL DEFAULT '{}',
  stop         INTEGER NOT NULL DEFAULT 0,
  credits      INTEGER NOT NULL DEFAULT 0,
  claimed_at   INTEGER NOT NULL DEFAULT 0,    -- when someone took on starting or finishing it
  followed_at  INTEGER NOT NULL DEFAULT 0,    -- when its events were last read
  deadline     INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  started_at   INTEGER,
  finished_at  INTEGER
);
CREATE INDEX idx_code_turns_session ON code_turns(session_id, created_at);
CREATE INDEX idx_code_turns_user ON code_turns(user_id);
-- A session runs one turn at a time.
CREATE UNIQUE INDEX idx_code_turns_open ON code_turns(session_id) WHERE state <> 'done';

-- A person's GitHub access. `secret` is AES-GCM encrypted by the app.
CREATE TABLE github_accounts (
  user_id    TEXT PRIMARY KEY,
  login      TEXT NOT NULL,
  secret     TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
