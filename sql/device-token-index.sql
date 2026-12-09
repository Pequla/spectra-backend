-- Optional performance improvement. Run once after importing spectra_v2.
-- All 2,032 migrated address tokens were distinct.
USE spectra_v2;
ALTER TABLE address ADD UNIQUE INDEX uq_address_token (token);
