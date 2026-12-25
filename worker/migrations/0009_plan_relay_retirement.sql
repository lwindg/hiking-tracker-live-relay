CREATE TABLE retired_plan_links (
  share_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  preupload_retirement INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (share_id, token_hash)
);
CREATE INDEX retired_plan_links_expiry ON retired_plan_links (expires_at);
CREATE INDEX retired_plan_link_preupload ON retired_plan_links (preupload_retirement, expires_at);

CREATE TABLE retired_pair_deliveries (
  inbox_id TEXT NOT NULL,
  share_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (inbox_id, share_id, token_hash)
);
CREATE INDEX retired_pair_deliveries_expiry ON retired_pair_deliveries (expires_at);
