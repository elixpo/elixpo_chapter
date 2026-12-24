CREATE TABLE usage_ledger_next (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  day        TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('text','search','image','video','audio','transcription')),
  model      TEXT NOT NULL,
  credits    INTEGER NOT NULL,
  run_id     TEXT,
  created_at INTEGER NOT NULL,
  extra      INTEGER NOT NULL DEFAULT 0
);
-- Newer kinds are kept as text, so nobody's balance changes.
INSERT INTO usage_ledger_next (id, user_id, day, kind, model, credits, run_id, created_at, extra)
SELECT id, user_id, day,
       CASE WHEN kind IN ('text','search','image','video','audio','transcription') THEN kind ELSE 'text' END,
       model, credits, run_id, created_at, extra FROM usage_ledger;
DROP TABLE usage_ledger;
ALTER TABLE usage_ledger_next RENAME TO usage_ledger;
CREATE INDEX idx_usage_user_day ON usage_ledger(user_id, day);
CREATE INDEX idx_usage_extra ON usage_ledger(user_id) WHERE extra > 0;
DROP TABLE gateway_tokens;
DROP TABLE sandboxes;
