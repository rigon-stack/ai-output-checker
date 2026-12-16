-- One key per person. Only the SHA-256 hash is stored; revoked keys are kept, never deleted.
CREATE TABLE IF NOT EXISTS api_keys (
  id          BIGSERIAL PRIMARY KEY,
  name        TEXT        NOT NULL,
  key_hash    TEXT        NOT NULL UNIQUE,
  key_prefix  TEXT        NOT NULL,
  daily_limit INTEGER     NOT NULL DEFAULT 20 CHECK (daily_limit >= 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at  TIMESTAMPTZ
);
-- At most one active key per name.
CREATE UNIQUE INDEX IF NOT EXISTS api_keys_one_active_per_name ON api_keys (name) WHERE revoked_at IS NULL;
-- Empty on rows made before API keys existed.
ALTER TABLE checks ADD COLUMN IF NOT EXISTS api_key_id BIGINT REFERENCES api_keys (id);
