import { z } from "zod";
import { DomainError } from "../contracts/domain";
import { canonicalTimezone, checkLocalDate, localDateAt, maximumInstant, minimumInstant, minuteMs } from "./time";

export const healthDetailTypes = { sleep_observations: "sleep_observation", health_measurements: "health_measurement" } as const;
export const healthRecoveryTables = ["sleep_observations", "health_measurements"] as const;
// #200: step_count is one day's total from one source, in steps.
export const healthMetrics = ["body_weight", "body_temperature", "resting_heart_rate", "condition", "step_count"] as const;
export const healthUnits = ["kg", "celsius", "bpm", "score_1_5", "steps"] as const;
const noNul = (max: number) => z.string().refine(value => [...value].length <= max && !value.includes("\0"));
export const healthNote = noNul(2000).nullable().default(null);
const date = z.string().refine(value => { try { checkLocalDate(value); return true; } catch { return false; } });
const timezone = z.string().max(64).refine(value => { try { canonicalTimezone(value); return true; } catch { return false; } });
const decimal3 = (value: number) => {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(value.toString());
  if (!match) return false;
  const precision = (match[2]?.length ?? 0) - Number(match[3] ?? 0);
  return precision <= 3;
};
export const measurementContent = z.object({
  measured_on: date, measured_at: z.string().max(40).nullable().default(null), timezone,
  metric: z.enum(healthMetrics), value: z.number().finite().positive().refine(decimal3), unit: z.enum(healthUnits),
  method: z.enum(["manual", "file", "synthetic", "device"]).default("manual"),
  source_label: noNul(200).nullable().default(null), note: healthNote,
}).strict().superRefine((row, context) => {
  const valid = row.metric === "body_weight" ? row.unit === "kg" && row.value <= 1000
    : row.metric === "body_temperature" ? row.unit === "celsius" && row.value <= 100
      : row.metric === "resting_heart_rate" ? row.unit === "bpm" && Number.isInteger(row.value) && row.value <= 500
        : row.metric === "step_count" ? row.unit === "steps" && Number.isInteger(row.value) && row.value <= 1000000
          : row.unit === "score_1_5" && Number.isInteger(row.value) && row.value <= 5;
  if (!valid) context.addIssue({ code: "custom", message: "Metric, value and unit are inconsistent" });
});
const base = { owner_id: z.string().min(1), id: z.uuid() };
const sleepRow = z.object({ ...base, sleep_date: date, timezone, sleep_minutes: z.number().int().min(0).max(1440).nullable(), quality: z.number().int().min(1).max(5).nullable(), note: noNul(2000).nullable(), bed_activity_id: z.uuid().nullable() }).strict()
  .refine(row => row.sleep_minutes !== null || row.quality !== null || row.bed_activity_id !== null);
const measurementRow = measurementContent.safeExtend({ ...base, measured_at: z.iso.datetime({ offset: true }).nullable(), method: z.enum(["manual", "file", "synthetic", "device"]), source_label: noNul(200).nullable(), note: noNul(2000).nullable() }).superRefine((row, context) => {
  if (row.measured_at !== null) {
    const instant = Date.parse(row.measured_at) / minuteMs;
    if (!Number.isInteger(instant) || instant < minimumInstant || instant > maximumInstant || localDateAt(instant, row.timezone) !== row.measured_on) context.addIssue({ code: "custom", message: "Measurement instant/date mismatch" });
  }
});
export const healthRecoveryRows = { sleep_observations: sleepRow, health_measurements: measurementRow };

/** The table check on metric, unit and value; named health_measurements_check by PostgreSQL as the table's first check. */
export const measurementMetricCheck = `CHECK((metric='body_weight' AND unit='kg' AND value>0 AND value<=1000)
 OR (metric='body_temperature' AND unit='celsius' AND value>0 AND value<=100)
 OR (metric='resting_heart_rate' AND unit='bpm' AND value>0 AND value<=500 AND value=trunc(value))
 OR (metric='condition' AND unit='score_1_5' AND value BETWEEN 1 AND 5 AND value=trunc(value))
 OR (metric='step_count' AND unit='steps' AND value>0 AND value<=1000000 AND value=trunc(value)))`;
export const healthSchemaSql = `
CREATE TABLE IF NOT EXISTS lp2.sleep_observations (
 owner_id text NOT NULL,id uuid NOT NULL,sleep_date date NOT NULL CHECK(sleep_date BETWEEN '1980-01-01' AND '2199-12-31'),timezone text NOT NULL,
 sleep_minutes integer CHECK(sleep_minutes BETWEEN 0 AND 1440),quality smallint CHECK(quality BETWEEN 1 AND 5),note text CHECK(length(note)<=2000),bed_activity_id uuid,
 PRIMARY KEY(owner_id,id),UNIQUE(owner_id,bed_activity_id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,bed_activity_id) REFERENCES lp2.activities(owner_id,id) ON DELETE RESTRICT,
 CHECK(sleep_minutes IS NOT NULL OR quality IS NOT NULL OR bed_activity_id IS NOT NULL));
CREATE TABLE IF NOT EXISTS lp2.health_measurements (
 owner_id text NOT NULL,id uuid NOT NULL,measured_on date NOT NULL CHECK(measured_on BETWEEN '1980-01-01' AND '2199-12-31'),measured_at timestamptz,timezone text NOT NULL,
 metric text NOT NULL,value numeric NOT NULL CHECK(value=round(value,3)),unit text NOT NULL,method text NOT NULL CHECK(method IN ('manual','file','synthetic','device')),
 source_label text CHECK(length(source_label)<=200),note text CHECK(length(note)<=2000),PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 ${measurementMetricCheck},
 CHECK(measured_at IS NULL OR (measured_at>=timestamptz '${new Date(minimumInstant * minuteMs).toISOString()}' AND measured_at<=timestamptz '${new Date(maximumInstant * minuteMs).toISOString()}' AND extract(epoch FROM measured_at)%60=0)));
CREATE INDEX IF NOT EXISTS sleep_observations_date_idx ON lp2.sleep_observations(owner_id,sleep_date,id);
CREATE INDEX IF NOT EXISTS health_measurements_date_idx ON lp2.health_measurements(owner_id,measured_on,id);
CREATE INDEX IF NOT EXISTS health_measurements_metric_idx ON lp2.health_measurements(owner_id,metric,measured_on,id);
CREATE OR REPLACE FUNCTION lp2.check_sleep_row(scope text,key uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.sleep_observations s JOIN lp2.records sr ON sr.owner_id=s.owner_id AND sr.id=s.id
 LEFT JOIN lp2.activities a ON a.owner_id=s.owner_id AND a.id=s.bed_activity_id
 LEFT JOIN lp2.records ar ON ar.owner_id=a.owner_id AND ar.id=a.id
 WHERE s.owner_id=scope AND s.id=key AND (
 NOT EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=s.owner_id AND d.record_id=s.id AND d.domain='sleep' AND d.confirmed)
 OR (s.bed_activity_id IS NOT NULL AND (a.activity_kind<>'bed_interval' OR a.time_kind<>'interval' OR a.timezone<>s.timezone
 OR (a.end_at AT TIME ZONE s.timezone)::date<>s.sleep_date
 OR (sr.status='cancelled' AND ar.status='active')
 OR NOT EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=a.owner_id AND d.record_id=a.id AND d.domain='sleep' AND d.confirmed))))) THEN
 RAISE EXCEPTION 'LP2 sleep bed invariant' USING ERRCODE='23514'; END IF;
 END $$;
CREATE OR REPLACE FUNCTION lp2.check_measurement_row(scope text,key uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.health_measurements h WHERE h.owner_id=scope AND h.id=key AND h.measured_at IS NOT NULL AND (h.measured_at AT TIME ZONE h.timezone)::date<>h.measured_on) THEN
 RAISE EXCEPTION 'LP2 measurement date invariant' USING ERRCODE='23514'; END IF;
 END $$;
CREATE OR REPLACE FUNCTION lp2.check_health_relations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE scope text; key uuid; affected uuid; old_key uuid; BEGIN
 scope:=CASE WHEN TG_OP='DELETE' THEN OLD.owner_id ELSE NEW.owner_id END;
 IF TG_TABLE_NAME='domain_assignments' THEN key:=CASE WHEN TG_OP='DELETE' THEN OLD.record_id ELSE NEW.record_id END;
 ELSE key:=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END; END IF;
 IF TG_TABLE_NAME='health_measurements' THEN PERFORM lp2.check_measurement_row(scope,key);
 ELSIF TG_TABLE_NAME='sleep_observations' THEN PERFORM lp2.check_sleep_row(scope,key);
 ELSE
 -- Both lookups use the same-owner primary/unique indexes; never scan an owner's entire history.
 FOR affected IN SELECT id FROM lp2.sleep_observations WHERE owner_id=scope AND (id=key OR bed_activity_id=key)
 LOOP PERFORM lp2.check_sleep_row(scope,affected); END LOOP;
 END IF;
 IF TG_OP='UPDATE' THEN
 IF TG_TABLE_NAME='domain_assignments' THEN old_key:=OLD.record_id; ELSE old_key:=OLD.id; END IF;
 IF OLD.owner_id IS DISTINCT FROM scope OR old_key IS DISTINCT FROM key THEN
 FOR affected IN SELECT id FROM lp2.sleep_observations WHERE owner_id=OLD.owner_id AND (id=old_key OR bed_activity_id=old_key)
 LOOP PERFORM lp2.check_sleep_row(OLD.owner_id,affected); END LOOP;
 END IF; END IF;
 RETURN NULL; END $$;
${["sleep_observations", "health_measurements", "activities", "domain_assignments", "records"].map(table => `DROP TRIGGER IF EXISTS health_relations ON lp2.${table};
CREATE CONSTRAINT TRIGGER health_relations AFTER INSERT OR UPDATE OR DELETE ON lp2.${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_health_relations();`).join("\n")}
`;

/** Cross-row restore checks supplement the scalar schemas and DB constraints. */
export function validateHealthRecovery(tables: Record<string, unknown[]>) {
  const invalid = (): never => { throw new DomainError("invalid_recovery_facts", "睡眠・健康の記録と関連に不整合があります。", 422); };
  const records = new Map((tables.records ?? []).map(raw => { const row = raw as { id: string; status: string }; return [row.id, row]; }));
  const activities = new Map((tables.activities ?? []).map(raw => { const row = raw as { id: string; activity_kind: string; time_kind: string; timezone: string | null; end_at: string | null }; return [row.id, row]; }));
  const sleepDomains = new Set((tables.domain_assignments ?? []).filter(raw => { const row = raw as { domain: string; confirmed: boolean }; return row.domain === "sleep" && row.confirmed; }).map(raw => (raw as { record_id: string }).record_id));
  const used = new Set<string>();
  for (const raw of tables.sleep_observations ?? []) {
    const result = sleepRow.safeParse(raw); if (!result.success) invalid(); const row = result.data!;
    if (!["active", "cancelled"].includes(records.get(row.id)?.status ?? "")) invalid();
    if (!sleepDomains.has(row.id)) invalid();
    if (row.bed_activity_id !== null) {
      const bed = activities.get(row.bed_activity_id);
      if (!bed || used.has(row.bed_activity_id) || bed.activity_kind !== "bed_interval" || bed.time_kind !== "interval" || bed.timezone !== row.timezone || bed.end_at === null || localDateAt(Date.parse(bed.end_at) / minuteMs, row.timezone) !== row.sleep_date || !sleepDomains.has(bed.id)) invalid();
      if (records.get(row.id)?.status === "cancelled" && records.get(row.bed_activity_id)?.status === "active") invalid();
      used.add(row.bed_activity_id);
    }
  }
  for (const raw of tables.health_measurements ?? []) { const result = measurementRow.safeParse(raw); if (!result.success || !["active", "cancelled"].includes(records.get(result.success ? result.data.id : "")?.status ?? "")) invalid(); }
}
