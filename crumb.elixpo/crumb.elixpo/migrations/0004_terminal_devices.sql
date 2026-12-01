-- Records that an account has signed in from the Crumb CLI (`crumb auth
-- login`), so the website can tell that Crumb is installed and skip the
-- install step. Only timestamps are kept: no device names, tokens or IP
-- addresses. A terminal can sign in before the account has a website row,
-- so there is no foreign key; the account-deletion webhook removes the row.
CREATE TABLE terminal_devices (
  user_id TEXT PRIMARY KEY,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
