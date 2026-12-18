-- For the web page. Safe to run again.

-- The broken rules of a check, as the API returned them. Empty on rows made before this migration.
ALTER TABLE checks ADD COLUMN IF NOT EXISTS broken JSONB;

-- The web page's own row: all visitors share its daily limit, and it counts toward the total limit like any key.
-- Its key_hash isn't a SHA-256 hex string, so no real key can ever match it.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM api_keys WHERE name = 'website' AND revoked_at IS NULL AND key_hash <> 'website:no-key'
  ) THEN
    RAISE EXCEPTION 'api_keys has an active real key named "website". Revoke it, then run the migrations again.';
  END IF;
  INSERT INTO api_keys (name, key_hash, key_prefix, daily_limit)
  SELECT 'website', 'website:no-key', 'website', 20
  WHERE NOT EXISTS (SELECT 1 FROM api_keys WHERE key_hash = 'website:no-key');
END $$;
