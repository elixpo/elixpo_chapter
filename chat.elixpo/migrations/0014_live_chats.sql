-- Turns run on their own, one at a time in each chat.
ALTER TABLE runs ADD COLUMN request TEXT;        -- JSON: what the turn was asked to do, without the message itself
ALTER TABLE runs ADD COLUMN claimed_at INTEGER;  -- set once, when the turn really starts
UPDATE runs SET status = 'failed', error = 'Interrupted', finished_at = started_at WHERE status = 'running';
CREATE UNIQUE INDEX idx_runs_one_per_chat ON runs(conversation_id) WHERE status = 'running';

-- A turn finished while the chat was not open.
ALTER TABLE conversations ADD COLUMN unread INTEGER NOT NULL DEFAULT 0;

-- Earlier versions of a message are kept and hidden. parent_id is the message
-- before it: '' for the first one, NULL (chats from before this) for the row before.
ALTER TABLE messages ADD COLUMN parent_id TEXT;
ALTER TABLE messages ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversations ADD COLUMN branched_from TEXT;

-- Temporary chats and their files are deleted when they end.
ALTER TABLE conversations ADD COLUMN temporary INTEGER NOT NULL DEFAULT 0;
ALTER TABLE assets ADD COLUMN temporary INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_conv_temporary ON conversations(updated_at) WHERE temporary = 1;
CREATE INDEX idx_assets_temporary ON assets(created_at) WHERE temporary = 1;
