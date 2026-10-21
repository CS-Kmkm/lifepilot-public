import { z } from "zod";
import { settingsConfigSchema } from "../contracts/lp2-settings";
import { fail } from "./kernel";
import { domains } from "./types";
export const settingsDetailTypes = { owner_settings: "owner_settings" } as const;
export const settingsRecoveryRows = { owner_settings: z.strictObject({ owner_id: z.string().min(1), id: z.uuid(), config: settingsConfigSchema }) };
const domainSet = `ARRAY[${domains.map(d => `'${d}'`).join(",")}]::text[]`;
const flags = ["home_health", "home_work", "search_health", "search_work", "external_ai_health", "external_ai_work"];
const keys = ["domain_order", "pinned_domains", "visible_domains", ...flags].sort();
/** The same complete shape settingsConfigSchema accepts, so a direct write can never store a configuration the app or restore refuses. */
export const settingsSchemaSql = `CREATE OR REPLACE FUNCTION lp2.settings_domains(value jsonb) RETURNS text[] LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN
 IF jsonb_typeof(value) IS DISTINCT FROM 'array' THEN RETURN NULL; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(value) e WHERE jsonb_typeof(e)<>'string') THEN RETURN NULL; END IF;
 RETURN ARRAY(SELECT e FROM jsonb_array_elements_text(value) WITH ORDINALITY AS t(e,n) ORDER BY n);
END $$;
CREATE OR REPLACE FUNCTION lp2.valid_settings_config(config jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE ordered text[]; visible text[]; pinned text[]; BEGIN
 IF jsonb_typeof(config) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
 IF ARRAY(SELECT k FROM jsonb_object_keys(config) k ORDER BY k COLLATE "C") IS DISTINCT FROM ARRAY[${keys.map(k => `'${k}'`).join(",")}]::text[] THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM unnest(ARRAY[${flags.map(k => `'${k}'`).join(",")}]::text[]) k WHERE jsonb_typeof(config->k)<>'boolean') THEN RETURN false; END IF;
 ordered := lp2.settings_domains(config->'domain_order'); visible := lp2.settings_domains(config->'visible_domains'); pinned := lp2.settings_domains(config->'pinned_domains');
 IF ordered IS NULL OR visible IS NULL OR pinned IS NULL THEN RETURN false; END IF;
 IF cardinality(ordered)<>7 OR NOT ordered <@ ${domainSet} OR NOT ${domainSet} <@ ordered THEN RETURN false; END IF;
 IF NOT visible <@ ${domainSet} OR cardinality(visible)<>(SELECT count(DISTINCT v) FROM unnest(visible) v) THEN RETURN false; END IF;
 IF cardinality(pinned)>2 OR NOT pinned <@ visible OR cardinality(pinned)<>(SELECT count(DISTINCT v) FROM unnest(pinned) v) THEN RETURN false; END IF;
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
