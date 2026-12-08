import { zoneNamePattern } from "./time";

/**
 * #230 C05: the permissioned diary ingestion bridge, independent of the food_planning AI permission (ai-context-schema.ts).
 * A diary permission, its stored texts, its extraction queue and the provenance of every source item a job received.
 * Physical version 36. Its tables are registered in lp2.records but are not detailTypes: the review search and the restore
 * bundle do not read diary text (recovery support is a separate change).
 */
export const diaryIngestionDetailTypes = {
  diary_ingestion_permissions: "diary_ingestion_permission",
  diary_ingestion_sources: "diary_ingestion_source",
  diary_ingestion_jobs: "diary_ingestion_job",
} as const;
export const diaryIngestionDestinations = ["local_only", "external_ai"] as const;
export const diaryIngestionJobStates = ["queued", "running", "extracted", "failed", "cancelled"] as const;
export const diaryIngestionEventTypes = ["activity", "meal", "purchase", "payment", "stock_change", "sleep", "measurement", "unsupported"] as const;
/** The longest stored diary text in code points; the same bound as one extraction run (diary-extraction.ts). */
export const maximumDiaryTextCodePoints = 50_000;

const values = (list: readonly string[]) => list.map(v => `'${v}'`).join(",");
const fk = (column: string, table: string) => `FOREIGN KEY(owner_id,${column}) REFERENCES lp2.${table}(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`;
const raiser = (s: string) => `RAISE EXCEPTION 'LP2 diary ingestion invariant: ${s}' USING ERRCODE='23514';`;

/** The detail type check of each diary table, as schemaSql writes it for detailTypes; lp2.check_detail_type exists by then. */
export const diaryIngestionDetailTriggersSql = Object.entries(diaryIngestionDetailTypes).map(([table, type]) => `DROP TRIGGER IF EXISTS detail_type ON lp2.${table};
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.${table}
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('${type}');`).join("\n");

export const diaryIngestionSchemaSql = `
-- One explicit permission per owner, with its own dedicated manual source connection. Only single diary texts are sent.
CREATE TABLE IF NOT EXISTS lp2.diary_ingestion_permissions(owner_id text NOT NULL,id uuid NOT NULL,enabled boolean NOT NULL,allow_external_ai boolean NOT NULL,
 destination text NOT NULL CHECK(destination IN (${values(diaryIngestionDestinations)})),send_scope text NOT NULL CHECK(send_scope='single_diary_text_only'),
 expires_at timestamptz CHECK(expires_at IS NULL OR isfinite(expires_at)),connection_id uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(owner_id,id),UNIQUE(owner_id),UNIQUE(owner_id,connection_id),${fk("id", "records")},${fk("connection_id", "source_connections")},
 CHECK(destination<>'external_ai' OR allow_external_ai));
-- A stored diary text: every change of its text, observation instant or timezone is a new source revision.
CREATE TABLE IF NOT EXISTS lp2.diary_ingestion_sources(owner_id text NOT NULL,id uuid NOT NULL,source_revision integer NOT NULL CHECK(source_revision BETWEEN 1 AND 2147483647),
 raw_text text NOT NULL CHECK(length(raw_text) BETWEEN 1 AND ${maximumDiaryTextCodePoints}),content_hash text NOT NULL CHECK(content_hash ~ '^[0-9a-f]{64}$'),
 observed_at timestamptz NOT NULL CHECK(isfinite(observed_at)),timezone text NOT NULL CHECK(timezone ~ '${zoneNamePattern}'),
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(owner_id,id),${fk("id", "records")});
-- One extraction of one source revision. A failure keeps its typed kind; nothing is received unless the job is extracted.
CREATE TABLE IF NOT EXISTS lp2.diary_ingestion_jobs(owner_id text NOT NULL,id uuid NOT NULL,source_id uuid NOT NULL,source_revision integer NOT NULL CHECK(source_revision BETWEEN 1 AND 2147483647),
 destination text NOT NULL CHECK(destination IN (${values(diaryIngestionDestinations)})),state text NOT NULL CHECK(state IN (${values(diaryIngestionJobStates)})),
 attempt integer NOT NULL DEFAULT 0 CHECK(attempt BETWEEN 0 AND 1000),error_kind text CHECK(length(error_kind) BETWEEN 1 AND 100),retryable boolean,error_detail text CHECK(length(error_detail)<=2000),
 model text CHECK(length(model) BETWEEN 1 AND 500),model_version text CHECK(length(model_version) BETWEEN 1 AND 200),prompt_version text CHECK(length(prompt_version) BETWEEN 1 AND 200),
 resolver_version text CHECK(length(resolver_version) BETWEEN 1 AND 200),summary_json jsonb CHECK(summary_json IS NULL OR jsonb_typeof(summary_json)='object'),
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz CHECK(finished_at IS NULL OR isfinite(finished_at)),
 PRIMARY KEY(owner_id,id),${fk("id", "records")},${fk("source_id", "diary_ingestion_sources")},
 CHECK((state='failed')=(error_kind IS NOT NULL AND retryable IS NOT NULL)),CHECK((state='extracted')=(summary_json IS NOT NULL)),
 CHECK((state IN ('extracted','failed','cancelled'))=(finished_at IS NOT NULL)),CHECK(state<>'running' OR attempt>=1));
CREATE INDEX IF NOT EXISTS diary_ingestion_jobs_source_idx ON lp2.diary_ingestion_jobs(owner_id,source_id);
-- Which diary event, source revision and job each received source item came from. Written once, never changed.
CREATE TABLE IF NOT EXISTS lp2.diary_ingestion_provenance(owner_id text NOT NULL,source_item_id uuid NOT NULL,diary_source_id uuid NOT NULL,
 diary_source_revision integer NOT NULL CHECK(diary_source_revision BETWEEN 1 AND 2147483647),job_id uuid NOT NULL,
 event_fingerprint text NOT NULL CHECK(event_fingerprint ~ '^diary:[0-9a-f-]{36}:[0-9a-f]{24}$'),event_classification text NOT NULL CHECK(event_classification IN (${values(diaryIngestionEventTypes)})),
 disposition text NOT NULL CHECK(disposition IN ('candidate','manual_only')),reason text CHECK(length(reason) BETWEEN 1 AND 200),
 missing_fields jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(missing_fields)='array'),evidence_spans jsonb NOT NULL CHECK(jsonb_typeof(evidence_spans)='array'),
 warnings jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(warnings)='array'),related_fingerprints jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(related_fingerprints)='array'),
 created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(owner_id,source_item_id),
 ${fk("source_item_id", "source_items")},${fk("diary_source_id", "diary_ingestion_sources")},${fk("job_id", "diary_ingestion_jobs")});
CREATE INDEX IF NOT EXISTS diary_ingestion_provenance_source_idx ON lp2.diary_ingestion_provenance(owner_id,diary_source_id);
CREATE OR REPLACE FUNCTION lp2.keep_diary_ingestion_provenance() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${raiser("provenance is immutable")} END $$;
DROP TRIGGER IF EXISTS diary_ingestion_provenance_immutable ON lp2.diary_ingestion_provenance;
CREATE TRIGGER diary_ingestion_provenance_immutable BEFORE UPDATE OR DELETE ON lp2.diary_ingestion_provenance FOR EACH ROW EXECUTE FUNCTION lp2.keep_diary_ingestion_provenance();
`;
