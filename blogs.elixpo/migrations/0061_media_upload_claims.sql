-- Keep unfinished uploads out of the inventory and storage totals.
CREATE TABLE media_upload_claims (
  upload_id TEXT PRIMARY KEY NOT NULL,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX media_upload_claims_expiry ON media_upload_claims(expires_at);
