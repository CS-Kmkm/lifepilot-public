import { z } from "zod";
import { areas, managementSections, settingsConfigSchema, usedDepths } from "../contracts/lp2-settings";
import { fail } from "./kernel";
export const settingsDetailTypes = { owner_settings: "owner_settings" } as const;
export const settingsRecoveryRows = { owner_settings: z.strictObject({ owner_id: z.string().min(1), id: z.uuid(), config: settingsConfigSchema }) };
const list = (values: readonly string[]) => `ARRAY[${values.map(v => `'${v}'`).join(",")}]::text[]`;
const areaSet = list(areas);
const flags = ["home_health", "home_work", "search_health", "search_work", "external_ai_health", "external_ai_work"];
const keys = ["domain_order", "pinned_domains", "visible_domains", ...flags].sort();
/** Keys of physical version 37 that a configuration stored before it lacks; either may be absent. */
const addedKeys = ["hidden_management", "recording_depth"];
/** The same complete shape settingsConfigSchema accepts, so a direct write can never store a configuration the app or restore refuses. */
export const settingsSchemaSql = `CREATE OR REPLACE FUNCTION lp2.settings_domains(value jsonb) RETURNS text[] LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN
 IF jsonb_typeof(value) IS DISTINCT FROM 'array' THEN RETURN NULL; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(value) e WHERE jsonb_typeof(e)<>'string') THEN RETURN NULL; END IF;
 RETURN ARRAY(SELECT e FROM jsonb_array_elements_text(value) WITH ORDINALITY AS t(e,n) ORDER BY n);
END $$;
CREATE OR REPLACE FUNCTION lp2.valid_settings_config(config jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE ordered text[]; visible text[]; pinned text[]; hidden text[]; BEGIN
 IF jsonb_typeof(config) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
 IF ARRAY(SELECT k FROM jsonb_object_keys(config) k WHERE k<>ALL(${list(addedKeys)}) ORDER BY k COLLATE "C") IS DISTINCT FROM ${list(keys)} THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM unnest(${list(flags)}) k WHERE jsonb_typeof(config->k)<>'boolean') THEN RETURN false; END IF;
 ordered := lp2.settings_domains(config->'domain_order'); visible := lp2.settings_domains(config->'visible_domains'); pinned := lp2.settings_domains(config->'pinned_domains');
 IF ordered IS NULL OR visible IS NULL OR pinned IS NULL THEN RETURN false; END IF;
 IF cardinality(ordered)<>${areas.length} OR NOT ordered <@ ${areaSet} OR NOT ${areaSet} <@ ordered THEN RETURN false; END IF;
 IF NOT visible <@ ${areaSet} OR cardinality(visible)<>(SELECT count(DISTINCT v) FROM unnest(visible) v) THEN RETURN false; END IF;
 IF cardinality(pinned)>2 OR NOT pinned <@ visible OR cardinality(pinned)<>(SELECT count(DISTINCT v) FROM unnest(pinned) v) THEN RETURN false; END IF;
 IF config ? 'recording_depth' THEN
  IF jsonb_typeof(config->'recording_depth') IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF ARRAY(SELECT k FROM jsonb_object_keys(config->'recording_depth') k ORDER BY k COLLATE "C") IS DISTINCT FROM ${list([...areas].sort())} THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_each(config->'recording_depth') d WHERE jsonb_typeof(d.value)<>'string' OR NOT (d.value#>>'{}')=ANY(${list(usedDepths)})) THEN RETURN false; END IF;
 END IF;
 IF config ? 'hidden_management' THEN
  hidden := lp2.settings_domains(config->'hidden_management');
  IF hidden IS NULL OR NOT hidden <@ ${list(managementSections)} OR cardinality(hidden)<>(SELECT count(DISTINCT v) FROM unnest(hidden) v) THEN RETURN false; END IF;
 END IF;
 RETURN true;
END $$;
CREATE TABLE IF NOT EXISTS lp2.owner_settings (
 owner_id text NOT NULL UNIQUE, id uuid NOT NULL, config jsonb NOT NULL CONSTRAINT owner_settings_config_shape CHECK(lp2.valid_settings_config(config)), PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);`;
/** One active settings record per owner; its configuration was already parsed by settingsConfigSchema. */
export function validateSettingsRecovery(t: { owner_settings: { id: string }[]; records: { id: string; record_type: string; status: string }[] }) {
  const records = new Map(t.records.map(r => [r.id, r]));
  if (t.owner_settings.length > 1 || t.owner_settings.some(s => records.get(s.id)?.record_type !== "owner_settings" || records.get(s.id)?.status !== "active")
    || t.records.filter(r => r.record_type === "owner_settings").length !== t.owner_settings.length) fail("invalid_recovery_facts", "表示と許可の設定が一致しません。", 422);
}
