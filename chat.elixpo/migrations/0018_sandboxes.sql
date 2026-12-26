-- Rented Linux sandboxes. One row for each that may still exist at the provider.
CREATE TABLE sandboxes (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  purpose      TEXT NOT NULL CHECK (purpose IN ('python', 'code')),
  owner_id     TEXT NOT NULL,              -- the conversation or code session it belongs to
  remote_id    TEXT,                       -- empty until the provider has answered
  state        TEXT NOT NULL CHECK (state IN ('starting', 'running', 'paused')),
  rate         REAL NOT NULL DEFAULT 0,    -- pollen a second
  lease_until  INTEGER NOT NULL DEFAULT 0, -- when it stops by itself
  paid_until   INTEGER NOT NULL DEFAULT 0, -- the time already charged to the person
  files        TEXT NOT NULL DEFAULT '[]', -- ids of the assets already copied in
  created_at   INTEGER NOT NULL,
  used_at      INTEGER NOT NULL,
  UNIQUE (purpose, owner_id)
);
CREATE INDEX idx_sandboxes_user ON sandboxes(user_id);
CREATE INDEX idx_sandboxes_state ON sandboxes(state, used_at);

-- Keys for the model gateway (/api/crumb/v1). Only the hash is kept.
CREATE TABLE gateway_tokens (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  session_id  TEXT,                        -- the code session, when it is for one
  run_id      TEXT,
  model       TEXT NOT NULL,               -- the one model it may ask for
  pack        TEXT NOT NULL,               -- whose other models stand in when that one fails
  max_credits INTEGER NOT NULL,
  used        INTEGER NOT NULL DEFAULT 0,
  expires_at  INTEGER NOT NULL,
  revoked_at  INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_gateway_tokens_user ON gateway_tokens(user_id);
CREATE INDEX idx_gateway_tokens_run ON gateway_tokens(run_id);

-- Usage can now be of any kind the app knows (UsageKind), so a new one needs no new table.
CREATE TABLE usage_ledger_next (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  day        TEXT NOT NULL,
  kind       TEXT NOT NULL,
  model      TEXT NOT NULL,
  credits    INTEGER NOT NULL,
  run_id     TEXT,
  created_at INTEGER NOT NULL,
  extra      INTEGER NOT NULL DEFAULT 0
);
INSERT INTO usage_ledger_next (id, user_id, day, kind, model, credits, run_id, created_at, extra)
SELECT id, user_id, day, kind, model, credits, run_id, created_at, extra FROM usage_ledger;
DROP TABLE usage_ledger;
ALTER TABLE usage_ledger_next RENAME TO usage_ledger;
CREATE INDEX idx_usage_user_day ON usage_ledger(user_id, day);
CREATE INDEX idx_usage_extra ON usage_ledger(user_id) WHERE extra > 0;
CREATE INDEX idx_usage_run ON usage_ledger(run_id) WHERE run_id IS NOT NULL;
