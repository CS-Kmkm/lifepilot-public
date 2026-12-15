import { z } from "zod";
import { defaultSettings, normalizeSettings, settingsConfigSchema, type SettingsConfigInput, type SettingsView } from "../contracts/lp2-settings";
import { fail, operationKey, parse, registerRecord, requestLabels, runCommand } from "./kernel";
import { assertRevisable } from "./fields";
import type { Lp2Store, SqlConnection } from "./types";
const saveInput = z.strictObject({ operation_key: operationKey, expected_revision: z.number().int().min(0).max(2147483647), config: settingsConfigSchema });
export async function readSettings(tx: SqlConnection, owner: string): Promise<SettingsView> {
  const row = (await tx.query<Omit<SettingsView, "config"> & { config: SettingsConfigInput }>("SELECT s.id,r.revision,s.config FROM lp2.owner_settings s JOIN lp2.records r USING(owner_id,id) WHERE s.owner_id=$1", [owner])).rows[0];
  // A configuration stored before physical version 37 stays as it is and reads with the depths it behaved as.
  return row ? { ...row, config: normalizeSettings(row.config) } : { id: null, revision: 0, config: defaultSettings() };
}
export class Lp2SettingsService {
  constructor(private readonly store: Lp2Store) {}
  get(owner: string) { return this.store.read(owner, tx => readSettings(tx, owner)); }
  async save(owner: string, raw: unknown) {
    const input = parse(saveInput, raw);
    return runCommand(this.store, owner, requestLabels["settings.save"], input, async tx => {
      const old = await readSettings(tx, owner);
      if (old.revision !== input.expected_revision) fail("settings_conflict", "設定が別の画面で変更されました。最新の設定と入力内容を比べてください。");
      assertRevisable(old.revision);
      const id = old.id ?? await registerRecord(tx, owner, "owner_settings");
      if (old.id) { await tx.query("UPDATE lp2.owner_settings SET config=$3::jsonb WHERE owner_id=$1 AND id=$2", [owner, id, JSON.stringify(input.config)]); await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, id]); }
      else await tx.query("INSERT INTO lp2.owner_settings(owner_id,id,config) VALUES($1,$2,$3::jsonb)", [owner, id, JSON.stringify(input.config)]);
      return { ...await readSettings(tx, owner), refs: [{ type: "owner_settings", id, revision: old.revision + 1 }] };
    });
  }
}
