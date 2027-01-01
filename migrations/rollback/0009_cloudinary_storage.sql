DROP TABLE cloudinary_connections;
ALTER TABLE assets DROP COLUMN cloud_name;
ALTER TABLE assets DROP COLUMN storage;
ALTER TABLE assets RENAME COLUMN storage_key TO r2_key;
