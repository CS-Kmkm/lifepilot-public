import type { z } from "zod";
import { careActionInput, careListInput, correctCareInput, correctOutfitInput, correctWearInput, createCareInput, createOutfitInput, createWearInput, outfitActionInput, outfitListInput, setOutfitItemsInput, wearActionInput, wearListInput, wearSelection, type CareDto, type OutfitDto, type WearDto } from "../contracts/lp2-wardrobe";
import { bumpPlanning, planningRecord, planningRef, uniquePlanningRefs, type PlanningRecord } from "./contexts";
import { assertRevisions, fail, parse, registerRecord, runCommand, uuid } from "./kernel";
import { activeWardrobeRecord, itemAvailability, ownedItemRow, ownedItemRows, requireUsableItem, wardrobePage, wardrobeRecords, wardrobeRefs, type OwnedItemRow } from "./owned-items";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

interface OutfitRow { id: string; name: string; note: string }
interface WearRow { id: string; worn_on: string; timezone: string; note: string; outfit_id: string | null; activity_id: string | null }
interface CareRow { id: string; owned_item_id: string; kind: CareDto["kind"]; performed_on: string | null; timezone: string; note: string; task_id: string | null; activity_id: string | null; transaction_id: string | null }
async function memberIds(tx: SqlConnection, owner: string, id: string) { return (await tx.query<{ id: string }>("SELECT owned_item_id AS id FROM lp2.outfit_items WHERE owner_id=$1 AND outfit_id=$2 ORDER BY owned_item_id", [owner, id])).rows.map(row => row.id); }
async function outfitRefs(tx: SqlConnection, owner: string, id: string) { return wardrobeRefs(tx, owner, [id, ...await memberIds(tx, owner, id)]); }
const recordColumns = "r.revision,r.status,r.certainty,r.source_item_id";
function indexedRows<T extends { id: string }>(rows: T[], ids: string[]) {
  if (rows.length !== new Set(ids).size) fail("not_found", "記録が見つかりません。", 404);
  return new Map(rows.map(row => [row.id, row]));
}
async function readOutfits(tx: SqlConnection, owner: string, ids: string[]): Promise<OutfitDto[]> {
  if (ids.length === 0) return [];
  const rows = indexedRows((await tx.query<OutfitRow & PlanningRecord>(`SELECT t.id,'outfit' AS type,t.name,t.note,${recordColumns} FROM lp2.outfits t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=ANY($2::uuid[])`, [owner, ids])).rows, ids);
  const links = (await tx.query<{ outfit_id: string; owned_item_id: string }>("SELECT outfit_id,owned_item_id FROM lp2.outfit_items WHERE owner_id=$1 AND outfit_id=ANY($2::uuid[]) ORDER BY outfit_id,owned_item_id", [owner, ids])).rows;
  const items = await ownedItemRows(tx, owner, links.map(row => row.owned_item_id)), members = new Map<string, OutfitDto["items"]>();
  for (const link of links) { const values = members.get(link.outfit_id) ?? []; values.push(itemAvailability(items.get(link.owned_item_id)!)); members.set(link.outfit_id, values); }
  return ids.map(id => ({ ...rows.get(id)!, items: members.get(id) ?? [] }));
}
async function readOutfit(tx: SqlConnection, owner: string, id: string): Promise<OutfitDto> { return (await readOutfits(tx, owner, [id]))[0]; }
async function wearRow(tx: SqlConnection, owner: string, id: string) {
  const record = await planningRecord(tx, owner, id, "wear");
  const row = (await tx.query<WearRow>("SELECT id,to_char(worn_on,'YYYY-MM-DD') AS worn_on,timezone,note,outfit_id,activity_id FROM lp2.wears WHERE owner_id=$1 AND id=$2", [owner, id])).rows[0];
  if (!row) fail("not_found", "着用記録が見つかりません。", 404);
  return { ...record, ...row };
}
async function snapshotRows(tx: SqlConnection, owner: string, id: string) { return (await tx.query<{ owned_item_id: string; item_name: string; item_revision: number }>("SELECT owned_item_id,item_name,item_revision FROM lp2.wear_items WHERE owner_id=$1 AND wear_id=$2 ORDER BY owned_item_id", [owner, id])).rows; }
async function wearRefs(tx: SqlConnection, owner: string, row: WearRow) { return wardrobeRefs(tx, owner, [row.id, row.outfit_id, row.activity_id, ...(await snapshotRows(tx, owner, row.id)).map(item => item.owned_item_id)]); }
async function readWears(tx: SqlConnection, owner: string, ids: string[]): Promise<WearDto[]> {
  if (ids.length === 0) return [];
  const rows = indexedRows((await tx.query<WearRow & PlanningRecord>(`SELECT t.id,'wear' AS type,to_char(t.worn_on,'YYYY-MM-DD') AS worn_on,t.timezone,t.note,t.outfit_id,t.activity_id,${recordColumns} FROM lp2.wears t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=ANY($2::uuid[])`, [owner, ids])).rows, ids);
  const snapshots = (await tx.query<{ wear_id: string; owned_item_id: string; item_name: string; item_revision: number }>("SELECT wear_id,owned_item_id,item_name,item_revision FROM lp2.wear_items WHERE owner_id=$1 AND wear_id=ANY($2::uuid[]) ORDER BY wear_id,owned_item_id", [owner, ids])).rows;
  const current = await ownedItemRows(tx, owner, snapshots.map(row => row.owned_item_id)), activities = await wardrobeRecords(tx, owner, [...rows.values()].map(row => row.activity_id));
  const members = new Map<string, WearDto["items"]>();
  for (const { wear_id, ...snapshot } of snapshots) { const values = members.get(wear_id) ?? []; values.push({ ...snapshot, current: itemAvailability(current.get(snapshot.owned_item_id)!) }); members.set(wear_id, values); }
  return ids.map(id => { const { activity_id, ...fields } = rows.get(id)!; return { ...fields, activity: activity_id ? activities.get(activity_id)! : null, items: members.get(id) ?? [] }; });
}
async function readWear(tx: SqlConnection, owner: string, id: string): Promise<WearDto> { return (await readWears(tx, owner, [id]))[0]; }
async function careRow(tx: SqlConnection, owner: string, id: string) {
  const record = await planningRecord(tx, owner, id, "care");
  const row = (await tx.query<CareRow>("SELECT id,owned_item_id,kind,to_char(performed_on,'YYYY-MM-DD') AS performed_on,timezone,note,task_id,activity_id,transaction_id FROM lp2.care_records WHERE owner_id=$1 AND id=$2", [owner, id])).rows[0];
  if (!row) fail("not_found", "手入れ記録が見つかりません。", 404);
  return { ...record, ...row };
}
async function careRefs(tx: SqlConnection, owner: string, row: CareRow) { return wardrobeRefs(tx, owner, [row.id, row.owned_item_id, row.task_id, row.activity_id, row.transaction_id]); }
async function readCareRecords(tx: SqlConnection, owner: string, ids: string[]): Promise<CareDto[]> {
  if (ids.length === 0) return [];
  const rows = indexedRows((await tx.query<CareRow & PlanningRecord>(`SELECT t.id,'care' AS type,t.owned_item_id,t.kind,to_char(t.performed_on,'YYYY-MM-DD') AS performed_on,t.timezone,t.note,t.task_id,t.activity_id,t.transaction_id,${recordColumns} FROM lp2.care_records t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=ANY($2::uuid[])`, [owner, ids])).rows, ids);
  const items = await ownedItemRows(tx, owner, [...rows.values()].map(row => row.owned_item_id)), records = await wardrobeRecords(tx, owner, [...rows.values()].flatMap(row => [row.task_id, row.activity_id, row.transaction_id]));
  return ids.map(id => { const { owned_item_id, task_id, activity_id, transaction_id, ...fields } = rows.get(id)!, item = items.get(owned_item_id)!;
    return { ...fields, owned_item: { ...itemAvailability(item), care_eligible: item.status === "active" && !["lent", "disposed"].includes(item.possession) }, task: task_id ? records.get(task_id)! : null, activity: activity_id ? records.get(activity_id)! : null, transaction: transaction_id ? records.get(transaction_id)! : null };
  });
}
async function readCare(tx: SqlConnection, owner: string, id: string): Promise<CareDto> { return (await readCareRecords(tx, owner, [id]))[0]; }
function distinct(refs: RecordRef[]) { if (new Set(refs.map(row => row.id)).size !== refs.length) fail("invalid_input", "同じ所有物を重複して選べません。", 422); }
async function evidence(tx: SqlConnection, owner: string, ref: RecordRef | null, prior: string | null) {
  if (!ref) return [];
  const record = await planningRecord(tx, owner, ref.id, ref.type);
  assertRevisions([planningRef(record)], [ref]);
  if (record.status !== "active" && record.id !== prior) fail("wardrobe_conflict", "取消済みの記録は新しく関連付けられません。");
  return [planningRef(record)];
}
async function selectWear(tx: SqlConnection, owner: string, selection: z.infer<typeof wearSelection>, includeUnavailable: boolean) {
  distinct(selection.items);
  if (selection.items.length === 0) fail("invalid_input", "着用した衣服を1点以上選んでください。", 422);
  const refs: RecordRef[] = [], items: OwnedItemRow[] = [];
  let outfitId: string | null = null;
  if (selection.kind === "outfit") {
    const outfit = await activeWardrobeRecord(tx, owner, selection.outfit.id, "outfit");
    assertRevisions([planningRef(outfit)], [selection.outfit]);
    const ids = await memberIds(tx, owner, outfit.id);
    if (ids.length !== selection.items.length || ids.some(id => !selection.items.some(ref => ref.id === id))) fail("outfit_selection_conflict", "コーディネートの現在の衣服をすべて読み込んで選び直してください。");
    refs.push(planningRef(outfit)); outfitId = outfit.id;
  }
  for (const ref of selection.items) {
    const row = await ownedItemRow(tx, owner, ref.id); assertRevisions([planningRef(row)], [ref]); requireUsableItem(row, includeUnavailable, true);
    items.push(row); refs.push(planningRef(row));
  }
  return { refs, items, outfitId };
}
async function writeSnapshots(tx: SqlConnection, owner: string, wearId: string, items: OwnedItemRow[]) {
  await tx.query("DELETE FROM lp2.wear_items WHERE owner_id=$1 AND wear_id=$2", [owner, wearId]);
  for (const row of items) await tx.query("INSERT INTO lp2.wear_items(owner_id,wear_id,owned_item_id,item_name,item_revision) VALUES($1,$2,$3,$4,$5)", [owner, wearId, row.id, row.name, row.revision]);
}

export class Lp2WardrobeService {
  constructor(private readonly store: Lp2Store) {}
  async createOutfit(owner: string, raw: unknown) {
    const input = parse(createOutfitInput, raw);
    return runCommand(this.store, owner, "outfit.create", input, async tx => {
      distinct(input.items);
      const refs: RecordRef[] = [];
      for (const ref of input.items) { const row = await ownedItemRow(tx, owner, ref.id); assertRevisions([planningRef(row)], [ref]); requireUsableItem(row, true, true); if (row.possession === "disposed") fail("unavailable_item", "処分済みの衣服は新しくコーディネートに加えられません。"); refs.push(planningRef(row)); }
      assertRevisions(refs, input.expected_revisions);
      const id = await registerRecord(tx, owner, "outfit");
      await tx.query("INSERT INTO lp2.outfits(owner_id,id,name,note) VALUES($1,$2,$3,$4)", [owner, id, input.name, input.note]);
      for (const ref of input.items) await tx.query("INSERT INTO lp2.outfit_items(owner_id,outfit_id,owned_item_id) VALUES($1,$2,$3)", [owner, id, ref.id]);
      return { outfit_id: id, refs: await outfitRefs(tx, owner, id) };
    });
  }
  async correctOutfit(owner: string, raw: unknown) {
    const input = parse(correctOutfitInput, raw);
    return runCommand(this.store, owner, "outfit.correct", input, async tx => {
      const row = await activeWardrobeRecord(tx, owner, input.outfit_id, "outfit"); assertRevisions(await outfitRefs(tx, owner, row.id), input.expected_revisions);
      await tx.query("UPDATE lp2.outfits SET name=$3,note=$4 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.name, input.note]); await bumpPlanning(tx, owner, row);
      return { outfit_id: row.id, refs: await outfitRefs(tx, owner, row.id) };
    });
  }
  async setOutfitItems(owner: string, raw: unknown) {
    const input = parse(setOutfitItemsInput, raw);
    return runCommand(this.store, owner, "outfit.set_items", input, async tx => {
      const row = await activeWardrobeRecord(tx, owner, input.outfit_id, "outfit"), prior = await memberIds(tx, owner, row.id); distinct(input.items);
      for (const ref of input.items) {
        const item = await ownedItemRow(tx, owner, ref.id); assertRevisions([planningRef(item)], [ref]);
        if (!prior.includes(item.id)) { requireUsableItem(item, true, true); if (item.possession === "disposed") fail("unavailable_item", "処分済みの衣服は新しくコーディネートに加えられません。"); }
      }
      assertRevisions(await wardrobeRefs(tx, owner, [row.id, ...prior, ...input.items.map(ref => ref.id)]), input.expected_revisions);
      await tx.query("DELETE FROM lp2.outfit_items WHERE owner_id=$1 AND outfit_id=$2", [owner, row.id]);
      for (const ref of input.items) await tx.query("INSERT INTO lp2.outfit_items(owner_id,outfit_id,owned_item_id) VALUES($1,$2,$3)", [owner, row.id, ref.id]);
      await bumpPlanning(tx, owner, row); return { outfit_id: row.id, refs: await outfitRefs(tx, owner, row.id) };
    });
  }
  async cancelOutfit(owner: string, raw: unknown) {
    const input = parse(outfitActionInput, raw);
    return runCommand(this.store, owner, "outfit.cancel", input, async tx => {
      const row = await activeWardrobeRecord(tx, owner, input.outfit_id, "outfit"); assertRevisions(await outfitRefs(tx, owner, row.id), input.expected_revisions); await bumpPlanning(tx, owner, row);
      await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, row.id]); return { outfit_id: row.id, refs: await outfitRefs(tx, owner, row.id) };
    });
  }
  async createWear(owner: string, raw: unknown) {
    const input = parse(createWearInput, raw);
    return runCommand(this.store, owner, "wear.create", input, async tx => {
      const selection = await selectWear(tx, owner, input.selection, input.include_unavailable), links = await evidence(tx, owner, input.activity, null);
      assertRevisions(uniquePlanningRefs([...selection.refs, ...links]), input.expected_revisions);
      const id = await registerRecord(tx, owner, "wear");
      await tx.query("INSERT INTO lp2.wears(owner_id,id,worn_on,timezone,note,outfit_id,activity_id) VALUES($1,$2,$3,$4,$5,$6,$7)", [owner, id, input.worn_on, input.timezone, input.note, selection.outfitId, input.activity?.id ?? null]);
      await writeSnapshots(tx, owner, id, selection.items); return { wear_id: id, refs: await wearRefs(tx, owner, await wearRow(tx, owner, id)) };
    });
  }
  async correctWear(owner: string, raw: unknown) {
    const input = parse(correctWearInput, raw);
    return runCommand(this.store, owner, "wear.correct", input, async tx => {
      const row = await wearRow(tx, owner, input.wear_id); await activeWardrobeRecord(tx, owner, row.id, "wear");
      const priorRefs = await wearRefs(tx, owner, row), links = await evidence(tx, owner, input.activity, row.activity_id);
      const selection = input.selection.action === "replace" ? await selectWear(tx, owner, input.selection.selection, input.include_unavailable) : null;
      assertRevisions(uniquePlanningRefs([...priorRefs, ...links, ...(selection?.refs ?? [])]), input.expected_revisions);
      await tx.query("UPDATE lp2.wears SET worn_on=$3,timezone=$4,note=$5,outfit_id=$6,activity_id=$7 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.worn_on, input.timezone, input.note, selection ? selection.outfitId : row.outfit_id, input.activity?.id ?? null]);
      if (selection) await writeSnapshots(tx, owner, row.id, selection.items);
      await bumpPlanning(tx, owner, row); return { wear_id: row.id, refs: await wearRefs(tx, owner, await wearRow(tx, owner, row.id)) };
    });
  }
  async cancelWear(owner: string, raw: unknown) {
    const input = parse(wearActionInput, raw);
    return runCommand(this.store, owner, "wear.cancel", input, async tx => {
      const row = await wearRow(tx, owner, input.wear_id); await activeWardrobeRecord(tx, owner, row.id, "wear"); assertRevisions(await wearRefs(tx, owner, row), input.expected_revisions); await bumpPlanning(tx, owner, row);
      await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, row.id]); return { wear_id: row.id, refs: await wearRefs(tx, owner, row) };
    });
  }
  private async careTargets(tx: SqlConnection, owner: string, input: z.infer<typeof createCareInput>, prior: CareRow | null) {
    const item = await ownedItemRow(tx, owner, input.owned_item.id); assertRevisions([planningRef(item)], [input.owned_item]);
    if (item.id !== prior?.owned_item_id) requireUsableItem(item, input.include_unavailable);
    return uniquePlanningRefs([planningRef(item), ...await evidence(tx, owner, input.task, prior?.task_id ?? null), ...await evidence(tx, owner, input.activity, prior?.activity_id ?? null), ...await evidence(tx, owner, input.transaction, prior?.transaction_id ?? null)]);
  }
  async createCare(owner: string, raw: unknown) {
    const input = parse(createCareInput, raw);
    return runCommand(this.store, owner, "care.create", input, async tx => {
      assertRevisions(await this.careTargets(tx, owner, input, null), input.expected_revisions);
      const id = await registerRecord(tx, owner, "care");
      await tx.query("INSERT INTO lp2.care_records(owner_id,id,owned_item_id,kind,performed_on,timezone,note,task_id,activity_id,transaction_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [owner, id, input.owned_item.id, input.kind, input.performed_on, input.timezone, input.note, input.task?.id ?? null, input.activity?.id ?? null, input.transaction?.id ?? null]);
      return { care_id: id, refs: await careRefs(tx, owner, await careRow(tx, owner, id)) };
    });
  }
  async correctCare(owner: string, raw: unknown) {
    const input = parse(correctCareInput, raw);
    return runCommand(this.store, owner, "care.correct", input, async tx => {
      const row = await careRow(tx, owner, input.care_id); await activeWardrobeRecord(tx, owner, row.id, "care");
      const next = await this.careTargets(tx, owner, input, row); assertRevisions(uniquePlanningRefs([...await careRefs(tx, owner, row), ...next]), input.expected_revisions);
      await tx.query("UPDATE lp2.care_records SET owned_item_id=$3,kind=$4,performed_on=$5,timezone=$6,note=$7,task_id=$8,activity_id=$9,transaction_id=$10 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.owned_item.id, input.kind, input.performed_on, input.timezone, input.note, input.task?.id ?? null, input.activity?.id ?? null, input.transaction?.id ?? null]);
      await bumpPlanning(tx, owner, row); return { care_id: row.id, refs: await careRefs(tx, owner, await careRow(tx, owner, row.id)) };
    });
  }
  async cancelCare(owner: string, raw: unknown) {
    const input = parse(careActionInput, raw);
    return runCommand(this.store, owner, "care.cancel", input, async tx => {
      const row = await careRow(tx, owner, input.care_id); await activeWardrobeRecord(tx, owner, row.id, "care"); assertRevisions(await careRefs(tx, owner, row), input.expected_revisions); await bumpPlanning(tx, owner, row);
      await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, row.id]); return { care_id: row.id, refs: await careRefs(tx, owner, row) };
    });
  }
  async getOutfit(owner: string, rawId: string) { const id = parse(uuid, rawId); return this.store.read(owner, async tx => ({ outfit: await readOutfit(tx, owner, id), refs: await outfitRefs(tx, owner, id) })); }
  async getWear(owner: string, rawId: string) { const id = parse(uuid, rawId); return this.store.read(owner, async tx => ({ wear: await readWear(tx, owner, id), refs: await wearRefs(tx, owner, await wearRow(tx, owner, id)) })); }
  async getCare(owner: string, rawId: string) { const id = parse(uuid, rawId); return this.store.read(owner, async tx => ({ care: await readCare(tx, owner, id), refs: await careRefs(tx, owner, await careRow(tx, owner, id)) })); }
  async listOutfits(owner: string, raw: unknown = {}) { const input = parse(outfitListInput, raw), { cursor: _cursor, limit: _limit, ...conditions } = input; return this.store.read(owner, tx => wardrobePage(tx, owner, "outfit", "outfits", input, conditions, [["position(lower(?) in lower(t.name))>0", input.q], ["EXISTS(SELECT 1 FROM lp2.outfit_items i WHERE i.owner_id=t.owner_id AND i.outfit_id=t.id AND i.owned_item_id=?::uuid)", input.owned_item_id]], ids => readOutfits(tx, owner, ids))); }
  async listWears(owner: string, raw: unknown = {}) { const input = parse(wearListInput, raw), { cursor: _cursor, limit: _limit, ...conditions } = input; return this.store.read(owner, tx => wardrobePage(tx, owner, "wear", "wears", input, conditions, [["t.worn_on>=?::date", input.from], ["t.worn_on<=?::date", input.to]], ids => readWears(tx, owner, ids))); }
  async listCare(owner: string, raw: unknown = {}) { const input = parse(careListInput, raw), { cursor: _cursor, limit: _limit, ...conditions } = input; return this.store.read(owner, tx => wardrobePage(tx, owner, "care", "care_records", input, conditions, [["t.performed_on>=?::date", input.from], ["t.performed_on<=?::date", input.to], ["(t.performed_on IS NULL)=?", input.undated], ["t.kind=?", input.kind], ["t.owned_item_id=?::uuid", input.owned_item_id]], ids => readCareRecords(tx, owner, ids))); }
}
