-- One row per research plan. No reference to the chat: deleting a chat must not give back the day's report.
CREATE TABLE research_runs (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  question        TEXT NOT NULL,
  title           TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('planned', 'running', 'done', 'stopped', 'cancelled')),
  run_id          TEXT,                        -- the turn that is working on it now
  day             TEXT,                        -- the day it was started
  ceiling         INTEGER NOT NULL DEFAULT 0,  -- credits it may never pass
  spent           INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);
CREATE INDEX idx_research_user_day ON research_runs(user_id, day);
CREATE INDEX idx_research_run ON research_runs(run_id) WHERE run_id IS NOT NULL;

-- A task that writes a research report each time.
ALTER TABLE tasks ADD COLUMN research INTEGER NOT NULL DEFAULT 0;
