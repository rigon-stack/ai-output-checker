-- For our own server (the gate). Safe to run again. It runs before the deploy, so the code that is live then must
-- keep working: every new column has a default or may be empty, and the old INSERT gives a valid OpenRouter row.

-- Where a check ran. Every row made before this is an OpenRouter row, and so is every row the old code inserts.
ALTER TABLE checks ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'openrouter';
ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_provider_check;
ALTER TABLE checks ADD CONSTRAINT checks_provider_check CHECK (provider IN ('openrouter', 'own'));

-- The gate's id of an own check; the web page uses it as the check's address. Empty for OpenRouter rows.
ALTER TABLE checks ADD COLUMN IF NOT EXISTS job_id UUID;
CREATE UNIQUE INDEX IF NOT EXISTS checks_job_id_key ON checks (job_id);
ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_job_id_only_own;
ALTER TABLE checks ADD CONSTRAINT checks_job_id_only_own CHECK ((provider = 'own') = (job_id IS NOT NULL));

-- 'left': the visitor left before there was an answer. Same full list as 005, for databases where 005 already ran.
ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_status_check;
ALTER TABLE checks ADD CONSTRAINT checks_status_check CHECK (status IN ('ok', 'failed', 'pending', 'left'));

-- Own checks nobody asked about for 10 minutes are set to 'left'; this keeps finding them cheap.
CREATE INDEX IF NOT EXISTS checks_own_pending ON checks (created_at) WHERE provider = 'own' AND status = 'pending';

-- The speed limit: checks started per bucket in one fixed minute. A bucket is an HMAC of a visitor's address or of a
-- key's name, never the address itself. Windows older than an hour are deleted by the request that adds one.
CREATE TABLE IF NOT EXISTS speed_limits (
  bucket       TEXT        NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count        INTEGER     NOT NULL CHECK (count > 0),
  PRIMARY KEY (bucket, window_start)
);
CREATE INDEX IF NOT EXISTS speed_limits_window_start ON speed_limits (window_start);
