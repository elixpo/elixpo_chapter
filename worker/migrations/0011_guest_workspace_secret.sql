-- Guest workspace ownership: hash of the per-browser guest secret.
-- Guest ids are shared with room members, so the id alone must not
-- authorize saving, deleting or listing a guest's workspaces.
ALTER TABLE scenes ADD COLUMN guest_secret_hash TEXT;
