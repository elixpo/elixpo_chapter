-- The text of attached files, kept with the page, slide or sheet it came from.
CREATE TABLE documents (
  asset_id    TEXT PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL,
  unit        TEXT NOT NULL CHECK (unit IN ('page', 'slide', 'sheet', 'part', 'lines')),
  pages       INTEGER NOT NULL,
  chars       INTEGER NOT NULL,
  scanned     INTEGER NOT NULL DEFAULT 0,  -- pages read from their picture
  note        TEXT NOT NULL DEFAULT '',    -- what could not be read
  embed_model TEXT,                        -- vectors of two models cannot be compared
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_documents_user ON documents(user_id);

-- The parts of one page, joined in order, are its exact text.
CREATE TABLE document_parts (
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  seq      INTEGER NOT NULL,
  user_id  TEXT NOT NULL,
  page     INTEGER NOT NULL,
  label    TEXT NOT NULL,
  text     TEXT NOT NULL,
  vector   BLOB,  -- one signed byte per dimension; NULL until it is indexed
  PRIMARY KEY (asset_id, seq)
);
CREATE INDEX idx_document_parts_user ON document_parts(user_id);
