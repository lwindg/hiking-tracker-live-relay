ALTER TABLE invites ADD COLUMN management_id TEXT;
UPDATE invites SET management_id = lower(hex(randomblob(16))) WHERE management_id IS NULL;
CREATE UNIQUE INDEX invites_management_id ON invites (management_id);

CREATE TRIGGER invites_assign_management_id AFTER INSERT ON invites
WHEN NEW.management_id IS NULL
BEGIN
  UPDATE invites SET management_id = lower(hex(randomblob(16))) WHERE code_hash = NEW.code_hash;
END;
