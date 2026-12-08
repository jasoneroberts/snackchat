-- Barcodes on snack packets, so scanning one finds the snack (and people stop
-- adding the same snack twice). A snack can have several: a single bag and a
-- multipack of the same crisps carry different barcodes. A barcode belongs to
-- one snack at most, hence the primary key on the code.
--
-- (snacks.barcode from 0001 only holds one code and was never used; it stays
-- empty.)
CREATE TABLE snack_barcodes (
  code       TEXT PRIMARY KEY,           -- normalised: 8 or 13 digits (shared/barcode.ts)
  snack_id   TEXT NOT NULL REFERENCES snacks(id),
  added_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX snack_barcodes_snack ON snack_barcodes(snack_id);
