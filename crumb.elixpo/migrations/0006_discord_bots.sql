-- Binds a Discord bot to the Crumb account that runs it (`crumb discord serve`),
-- so only that account's Crumb relay connection can route messages as that bot.
-- The relay adds the row the first time the account connects the bot, and
-- refuses the same bot id from any other account afterwards. Only ids are kept:
-- no bot tokens, server names or messages. Like discord_links there is no
-- foreign key; the account-deletion webhook removes the rows.
CREATE TABLE discord_bots (
  bot_user_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX discord_bots_user_id ON discord_bots (user_id);
