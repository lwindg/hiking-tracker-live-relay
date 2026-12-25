-- The opening window ends at the deadline carried by the immutable managed address.
CREATE TABLE managed_mailbox_openings (
  mailbox_id TEXT PRIMARY KEY,
  opening_deadline INTEGER NOT NULL,
  preopening_retirement INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX managed_mailbox_openings_deadline ON managed_mailbox_openings (opening_deadline);
CREATE INDEX managed_mailbox_preopening_retirements ON managed_mailbox_openings (preopening_retirement, opening_deadline);
