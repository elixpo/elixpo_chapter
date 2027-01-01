-- Org member invites (per-user/email invitations with status tracking)
CREATE TABLE IF NOT EXISTS org_member_invites (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  role TEXT NOT NULL DEFAULT 'write',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined')),
  invited_by TEXT NOT NULL REFERENCES users(id),
  invite_token TEXT NOT NULL, -- unique token for the invite link
  expires_at INTEGER DEFAULT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(org_id, email)
);

CREATE INDEX IF NOT EXISTS idx_org_member_invites_org ON org_member_invites(org_id);
CREATE INDEX IF NOT EXISTS idx_org_member_invites_token ON org_member_invites(invite_token);
CREATE INDEX IF NOT EXISTS idx_org_member_invites_email ON org_member_invites(email);