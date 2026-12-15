-- Email lookups are case-insensitive (lower(email) = lower(?)); index the
-- expression so they stay fast. Not UNIQUE: rows from before the change may
-- differ only in case (the incident's look-alike accounts, now disabled).
CREATE INDEX IF NOT EXISTS idx_users_email_lower ON users(lower(email));
