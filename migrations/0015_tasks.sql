-- Work the agent does on its own at a set time. Each run is an ordinary chat.
CREATE TABLE tasks (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  prompt          TEXT NOT NULL,
  pack            TEXT NOT NULL,
  repeat          TEXT NOT NULL CHECK (repeat IN ('once', 'daily', 'weekdays', 'weekly', 'monthly')),
  time            TEXT NOT NULL,             -- HH:MM on the clock of `zone`
  zone            TEXT NOT NULL,             -- IANA name
  date            TEXT,                      -- once: YYYY-MM-DD
  days            TEXT NOT NULL DEFAULT '',  -- weekly: digits, 0 is Sunday
  month_day       INTEGER,                   -- monthly: 1 to 31
  credit_limit    INTEGER NOT NULL,          -- for one run
  email           INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'done')),
  reason          TEXT,                      -- why it was paused, or what went wrong last
  failures        INTEGER NOT NULL DEFAULT 0, -- in a row
  next_run_at     INTEGER,
  running_run     TEXT,                      -- set while a run is going on
  last_run_at     INTEGER,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL, -- the last result
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX idx_tasks_user ON tasks(user_id, created_at);
CREATE INDEX idx_tasks_due ON tasks(next_run_at) WHERE status = 'active';
CREATE INDEX idx_tasks_running ON tasks(running_run) WHERE running_run IS NOT NULL;
CREATE INDEX idx_tasks_conversation ON tasks(conversation_id);
