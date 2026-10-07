// Runs on every cold start, so each statement must be idempotent and avoid locks once applied.
export const applicationTables = ["lifepilot_state", "lifepilot_rate_limits"] as const;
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
