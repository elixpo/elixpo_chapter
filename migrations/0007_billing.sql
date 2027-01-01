-- Current plan per user, written only by the Elixpo Pay webhook.
CREATE TABLE entitlements (
  user_id    TEXT PRIMARY KEY,
  tier       TEXT NOT NULL,
  status     TEXT NOT NULL,
  active     INTEGER NOT NULL,
  expires_at TEXT,
  version    INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- Metered usage. credits are integers; see src/lib/billing/plans.ts.
CREATE TABLE usage_ledger (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  day        TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('text','search','image','video','audio','transcription')),
  model      TEXT NOT NULL,
  credits    INTEGER NOT NULL,
  run_id     TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_usage_user_day ON usage_ledger(user_id, day);

-- Inbound webhook ids already handled.
CREATE TABLE webhook_events (
  id          TEXT PRIMARY KEY,
  source      TEXT NOT NULL,
  type        TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

-- Fixed-window request counters.
CREATE TABLE rate_limits (
  bucket       TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  hits         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, window_start)
);
