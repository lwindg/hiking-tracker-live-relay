-- pairing-v1 §4.1: what the recipient did with a delivery (deleted or joined again), kept when the delivery is replaced.
ALTER TABLE pair_deliveries ADD COLUMN reply TEXT;
ALTER TABLE pair_deliveries ADD COLUMN replied_at INTEGER;
