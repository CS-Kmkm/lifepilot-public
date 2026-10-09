// Runs on every cold start, so each statement must be idempotent and avoid locks once applied.
export const applicationTables = ["lifepilot_state", "lifepilot_rate_limits", "lifepilot_receipt_originals"] as const;
export const schemaSql = `
CREATE TABLE IF NOT EXISTS lifepilot_state (
  owner_id text PRIMARY KEY,
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS lifepilot_rate_limits (
  limiter_key text PRIMARY KEY,
  attempts jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(attempts) = 'array'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Receipt image bytes stay out of lifepilot_state so routine snapshots and commands never read or rewrite them.
CREATE TABLE IF NOT EXISTS lifepilot_receipt_originals (
  owner_id text NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  mime text NOT NULL,
  bytes bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, sha256)
);
-- JPEG/PNG/WebP are already compressed; skip pglz attempts. Checked first to avoid the ALTER lock on every cold start.
DO $$
BEGIN
  IF (SELECT attstorage FROM pg_attribute WHERE attrelid = 'lifepilot_receipt_originals'::regclass AND attname = 'bytes') <> 'e' THEN
    ALTER TABLE lifepilot_receipt_originals ALTER COLUMN bytes SET STORAGE EXTERNAL;
  END IF;
END $$;
-- RLS without policies hides the tables from hosted auto-generated APIs (Supabase Data API).
-- The app connects as the table owner, which RLS does not restrict unless FORCE is set.
-- Checked first because ALTER TABLE takes an exclusive lock even when nothing changes.
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[${applicationTables.map(table => `'${table}'`).join(", ")}] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass(tbl)) THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    END IF;
  END LOOP;
END $$;
`;
