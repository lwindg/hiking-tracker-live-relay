-- plan-link-v1 §3: sealed trip plans, hashes of invite codes and write tokens, and per-day counters.
CREATE TABLE invites (
  code_hash TEXT PRIMARY KEY,
  label TEXT,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE plan_links (
  share_id TEXT PRIMARY KEY,
  invite_hash TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  version INTEGER NOT NULL,
  sealed TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX plan_links_invite ON plan_links (invite_hash, expires_at);
CREATE INDEX plan_links_expiry ON plan_links (expires_at);
CREATE TABLE plan_link_counters (
  key TEXT PRIMARY KEY,
  day INTEGER NOT NULL,
  count INTEGER NOT NULL
);
