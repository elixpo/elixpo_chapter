-- Without the column, hidden versions would show up as extra messages.
DELETE FROM messages WHERE hidden = 1;
DROP INDEX idx_assets_temporary;
DROP INDEX idx_conv_temporary;
ALTER TABLE assets DROP COLUMN temporary;
ALTER TABLE conversations DROP COLUMN temporary;
ALTER TABLE conversations DROP COLUMN branched_from;
ALTER TABLE messages DROP COLUMN hidden;
ALTER TABLE messages DROP COLUMN parent_id;
ALTER TABLE conversations DROP COLUMN unread;
DROP INDEX idx_runs_one_per_chat;
ALTER TABLE runs DROP COLUMN claimed_at;
ALTER TABLE runs DROP COLUMN request;
