-- The daily podcast and news. One row for each show on each day (UTC).
CREATE TABLE shows (
  id TEXT PRIMARY KEY,            -- podcast-2026-12-23
  kind TEXT NOT NULL CHECK (kind IN ('podcast', 'news')),
  day TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  source_url TEXT NOT NULL,
  source_name TEXT NOT NULL,
  duration REAL NOT NULL,         -- seconds
  lines TEXT NOT NULL,            -- JSON: [{ speaker, text, start }]
  audio TEXT NOT NULL,            -- JSON: { key, mime, size }
  images TEXT NOT NULL,           -- JSON: [{ key, mime, size, alt, start }]
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_shows_kind ON shows(kind, day DESC);
