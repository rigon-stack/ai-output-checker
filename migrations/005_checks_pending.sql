-- A row is now saved before the model is called and stays 'pending' until the call ends.
-- Dropped and re-added in one go, so running this again is safe.
ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_status_check;
ALTER TABLE checks ADD CONSTRAINT checks_status_check CHECK (status IN ('ok', 'failed', 'pending'));
