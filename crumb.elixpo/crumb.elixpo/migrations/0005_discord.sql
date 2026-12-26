-- Links a Crumb account to one Discord account, so the Crumb relay knows
-- whose Crumb should answer when that Discord user mentions any Crumb-powered
-- bot. Only the Discord user id and username are kept: no Discord tokens,
-- emails or messages. A Discord account can be linked to one Crumb account at
-- a time. Like terminal_devices there is no foreign key; the account-deletion
-- webhook removes the row.
CREATE TABLE discord_links (
  user_id TEXT PRIMARY KEY,
  discord_user_id TEXT NOT NULL UNIQUE,
  discord_username TEXT NOT NULL,
  linked_at INTEGER NOT NULL
);
