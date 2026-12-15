-- pairing-v1 §4–5: sealed inboxes of paired people and their deliveries; an invite may carry its own inbox limit.
ALTER TABLE invites ADD COLUMN inbox_limit INTEGER;
CREATE TABLE pair_inboxes (
  inbox_id TEXT PRIMARY KEY,
  invite_hash TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  proof_hash TEXT NOT NULL,
  header TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  accepted_at INTEGER,
  closed_at INTEGER,
  last_delivery_at INTEGER,
  expires_at INTEGER NOT NULL
);
CREATE INDEX pair_inboxes_invite ON pair_inboxes (invite_hash, expires_at);
CREATE INDEX pair_inboxes_expiry ON pair_inboxes (expires_at);
CREATE TABLE pair_deliveries (
  inbox_id TEXT NOT NULL,
  share_id TEXT NOT NULL,
  sealed TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER,
  PRIMARY KEY (inbox_id, share_id)
);
