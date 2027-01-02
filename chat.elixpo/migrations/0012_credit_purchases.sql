-- Extra credits bought once. They do not reset. Written only by the Elixpo Pay webhook.
CREATE TABLE credit_purchases (
  id         TEXT PRIMARY KEY,       -- Elixpo Pay transaction id, so a repeat adds nothing
  user_id    TEXT NOT NULL,
  credits    INTEGER NOT NULL,
  currency   TEXT NOT NULL,
  amount     INTEGER NOT NULL,       -- minor units, as charged
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_credit_purchases_user ON credit_purchases(user_id);

-- The part of `credits` that came from extra credits instead of the daily allowance.
ALTER TABLE usage_ledger ADD COLUMN extra INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_usage_extra ON usage_ledger(user_id) WHERE extra > 0;
