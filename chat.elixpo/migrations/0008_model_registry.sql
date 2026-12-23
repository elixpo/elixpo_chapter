-- Live copy of the Pollinations catalogue, refreshed by the scheduled worker.
CREATE TABLE models (
  id           TEXT PRIMARY KEY,
  category     TEXT NOT NULL,
  title        TEXT NOT NULL,
  publisher    TEXT NOT NULL,
  data         TEXT NOT NULL,
  health       TEXT NOT NULL DEFAULT 'unknown',
  first_seen   INTEGER NOT NULL,
  last_seen    INTEGER NOT NULL,
  retired_at   INTEGER
);
CREATE INDEX idx_models_category ON models(category, retired_at);

-- What changed between refreshes: added, retired, price, capability.
CREATE TABLE model_changes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  model_id   TEXT NOT NULL,
  change     TEXT NOT NULL CHECK (change IN ('added','retired','restored','price','capability')),
  detail     TEXT NOT NULL DEFAULT '',
  seen_at    INTEGER NOT NULL
);
CREATE INDEX idx_model_changes_seen ON model_changes(seen_at DESC);
