import type { z } from "zod";
import { correctOwnedItemInput, createOwnedItemInput, itemAgeQueryInput, ownedItemActionInput, ownedItemListInput, type ClothingDto, type ItemAvailabilityDto, type OwnedItemDto, type WardrobePage } from "../contracts/lp2-wardrobe";
import { bumpPlanning, decodePlanningCursor, encodePlanningCursor, planningQueryFingerprint, planningRecord, planningRef, type PlanningRecord } from "./contexts";
import { confirmedDomains, replaceConfirmedDomains } from "./fields";
import { assertRevisions, fail, parse, registerRecord, runCommand, uuid } from "./kernel";
import type { Domain, Lp2Store, RecordRef, SqlConnection } from "./types";

export interface OwnedItemRow extends PlanningRecord { name: string; note: string; item_kind: OwnedItemDto["item_kind"]; possession: OwnedItemDto["possession"]; disposed_on: string | null; acquired_on: string | null; location: string | null; purchase_line_id: string | null; domains: Domain[] }
const columns = `t.id,'owned_item' AS type,t.name,t.note,t.item_kind,t.possession,to_char(t.disposed_on,'YYYY-MM-DD') AS disposed_on,to_char(t.acquired_on,'YYYY-MM-DD') AS acquired_on,t.location,t.purchase_line_id,r.revision,r.status,r.certainty,r.source_item_id,${confirmedDomains("t")} AS domains`;
export async function ownedItemRows(tx: SqlConnection, owner: string, ids: string[]): Promise<Map<string, OwnedItemRow>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = (await tx.query<OwnedItemRow>(`SELECT ${columns} FROM lp2.owned_items t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=ANY($2::uuid[])`, [owner, unique])).rows;
  if (rows.length !== unique.length) fail("not_found", "所有物が見つかりません。", 404);
  return new Map(rows.map(row => [row.id, row]));
}
export async function ownedItemRow(tx: SqlConnection, owner: string, id: string): Promise<OwnedItemRow> {
  return (await ownedItemRows(tx, owner, [id])).get(id)!;
}
export const itemAvailability = (row: OwnedItemRow): ItemAvailabilityDto => ({ ...planningRef(row), status: row.status, certainty: row.certainty, source_item_id: row.source_item_id, name: row.name, item_kind: row.item_kind, possession: row.possession, available: row.status === "active" && row.item_kind === "clothing" && !["disposed", "lent"].includes(row.possession) });
export function requireUsableItem(row: OwnedItemRow, includeUnavailable: boolean, clothing = false) {
  if (row.status !== "active" || (clothing && row.item_kind !== "clothing")) fail("wardrobe_conflict", "取消済みの所有物や衣服以外は新しく選べません。");
  if (["disposed", "lent"].includes(row.possession) && !includeUnavailable) fail("unavailable_item", "処分済み・貸出中の物の過去の実績を記録する場合は、明示的に確認してください。");
}
export async function wardrobeRecords(tx: SqlConnection, owner: string, ids: (string | null)[]): Promise<Map<string, PlanningRecord>> {
  const unique = [...new Set(ids.filter((id): id is string => id !== null))].sort();
  if (unique.length === 0) return new Map();
  const rows = (await tx.query<PlanningRecord>("SELECT id,record_type AS type,revision,status,certainty,source_item_id FROM lp2.records WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id", [owner, unique])).rows;
  if (rows.length !== unique.length) fail("not_found", "記録が見つかりません。", 404);
  return new Map(rows.map(row => [row.id, row]));
}
export async function wardrobeRefs(tx: SqlConnection, owner: string, ids: (string | null)[]): Promise<RecordRef[]> { return [...(await wardrobeRecords(tx, owner, ids)).values()].map(planningRef); }
export async function activeWardrobeRecord(tx: SqlConnection, owner: string, id: string, type: string) {
  const row = await planningRecord(tx, owner, id, type);
  if (row.status !== "active") fail("wardrobe_conflict", "取消済みの記録は訂正できません。");
  return row;
}
type ItemFields = z.infer<typeof createOwnedItemInput>;
const emptyClothing: ClothingDto = { category: null, colors: null, size: null, material: null, purpose: null, seasons: [] };
async function writeExtensions(tx: SqlConnection, owner: string, id: string, input: ItemFields) {
  await tx.query("DELETE FROM lp2.clothing_seasons WHERE owner_id=$1 AND owned_item_id=$2", [owner, id]);
  await tx.query("DELETE FROM lp2.clothing_details WHERE owner_id=$1 AND id=$2", [owner, id]);
  if (input.item_kind === "clothing") {
    const c = input.clothing ?? emptyClothing;
    await tx.query("INSERT INTO lp2.clothing_details(owner_id,id,category,colors,size,material,purpose) VALUES($1,$2,$3,$4,$5,$6,$7)", [owner, id, c.category, c.colors, c.size, c.material, c.purpose]);
    for (const season of c.seasons) await tx.query("INSERT INTO lp2.clothing_seasons(owner_id,owned_item_id,season) VALUES($1,$2,$3)", [owner, id, season]);
  }
  await tx.query("DELETE FROM lp2.owned_item_images WHERE owner_id=$1 AND owned_item_id=$2", [owner, id]);
  for (const [position, url] of input.images.entries()) await tx.query("INSERT INTO lp2.owned_item_images(owner_id,owned_item_id,position,url) VALUES($1,$2,$3,$4)", [owner, id, position, url]);
  await replaceConfirmedDomains(tx, owner, id, [...new Set<Domain>([...input.domains, ...(input.item_kind === "clothing" ? ["wardrobe" as const] : [])])]);
}
async function checkProof(tx: SqlConnection, owner: string, input: ItemFields, prior: string | null) {
  if (!input.purchase_line) return;
  const line = await planningRecord(tx, owner, input.purchase_line.id, "purchase_line");
  assertRevisions([planningRef(line)], [input.purchase_line]);
  if (line.id === prior) return;
  const row = (await tx.query<{ kind: string; line_status: string; purchase_status: string; product_status: string }>("SELECT p.product_kind AS kind,r.status AS line_status,pr.status AS purchase_status,qr.status AS product_status FROM lp2.purchase_lines l JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.id JOIN lp2.records pr ON pr.owner_id=l.owner_id AND pr.id=l.purchase_id JOIN lp2.records qr ON qr.owner_id=p.owner_id AND qr.id=p.id WHERE l.owner_id=$1 AND l.id=$2", [owner, line.id])).rows[0];
  if (!row || row.kind !== "durable" || [row.line_status, row.purchase_status, row.product_status].some(status => status !== "active")) fail("invalid_acquisition_proof", "新しい取得元には有効な耐久品の購入明細を選んでください。");
}
const ageDays = (on: string | null, asOf: string | undefined) => !on || !asOf || on > asOf ? null : Math.round((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${on}T00:00:00Z`)) / 86400000);
export async function readOwnedItems(tx: SqlConnection, owner: string, ids: string[], asOf?: string): Promise<OwnedItemDto[]> {
  const items = await ownedItemRows(tx, owner, ids);
  if (items.size === 0) return [];
  const itemIds = [...items.keys()], clothingIds = [...items.values()].filter(row => row.item_kind === "clothing").map(row => row.id);
  const details = clothingIds.length ? (await tx.query<{ id: string } & Omit<ClothingDto, "seasons">>("SELECT id,category,colors,size,material,purpose FROM lp2.clothing_details WHERE owner_id=$1 AND id=ANY($2::uuid[])", [owner, clothingIds])).rows : [];
  const clothing = new Map<string, ClothingDto>(details.map(({ id, ...attributes }) => [id, { ...attributes, seasons: [] }]));
  if (clothing.size !== clothingIds.length) fail("not_found", "衣服の属性が見つかりません。", 404);
  if (clothingIds.length) for (const row of (await tx.query<{ owned_item_id: string; season: ClothingDto["seasons"][number] }>("SELECT owned_item_id,season FROM lp2.clothing_seasons WHERE owner_id=$1 AND owned_item_id=ANY($2::uuid[]) ORDER BY owned_item_id,season", [owner, clothingIds])).rows) clothing.get(row.owned_item_id)!.seasons.push(row.season);
  const images = new Map<string, string[]>();
  for (const row of (await tx.query<{ owned_item_id: string; url: string }>("SELECT owned_item_id,url FROM lp2.owned_item_images WHERE owner_id=$1 AND owned_item_id=ANY($2::uuid[]) ORDER BY owned_item_id,position", [owner, itemIds])).rows) { const urls = images.get(row.owned_item_id) ?? []; urls.push(row.url); images.set(row.owned_item_id, urls); }
  const lineIds = [...new Set([...items.values()].flatMap(row => row.purchase_line_id ? [row.purchase_line_id] : []))];
  const sources = lineIds.length ? (await tx.query<{ id: string; product_id: string; purchase_id: string; name: string; product_kind: string; title: string; purchased_on: string | null }>("SELECT l.id,l.product_id,l.purchase_id,p.name,p.product_kind,b.title,to_char(b.purchased_on,'YYYY-MM-DD') AS purchased_on FROM lp2.purchase_lines l JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id JOIN lp2.purchases b ON b.owner_id=l.owner_id AND b.id=l.purchase_id WHERE l.owner_id=$1 AND l.id=ANY($2::uuid[])", [owner, lineIds])).rows : [];
  if (sources.length !== lineIds.length) fail("not_found", "取得元が見つかりません。", 404);
  const records = await wardrobeRecords(tx, owner, sources.flatMap(row => [row.id, row.product_id, row.purchase_id]));
  const proofs = new Map(sources.map(source => [source.id, { line: records.get(source.id)!, product: { ...records.get(source.product_id)!, name: source.name, product_kind: source.product_kind }, purchase: { ...records.get(source.purchase_id)!, title: source.title, purchased_on: source.purchased_on } }]));
  return ids.map(id => {
    const row = items.get(id)!, purchase_proof = row.purchase_line_id ? proofs.get(row.purchase_line_id)! : null, purchasedOn = purchase_proof?.purchase.purchased_on ?? null;
    return { ...row, clothing: clothing.get(id) ?? null, images: images.get(id) ?? [], purchase_proof, age: { as_of: asOf ?? null, acquired_age_days: ageDays(row.acquired_on, asOf), purchase_age_days: ageDays(purchasedOn, asOf), acquired_future: asOf && row.acquired_on ? row.acquired_on > asOf : null, purchase_future: asOf && purchasedOn ? purchasedOn > asOf : null } };
  });
}
export async function readOwnedItem(tx: SqlConnection, owner: string, id: string, asOf?: string): Promise<OwnedItemDto> { return (await readOwnedItems(tx, owner, [id], asOf))[0]; }
/** Query-bound, owner-bound keyset paging. Counts are computed before continuation. */
export async function wardrobePage<T>(tx: SqlConnection, owner: string, family: string, table: string, input: { cursor?: string; limit: number; status: string }, conditions: object, filters: [string, unknown][], read: (ids: string[]) => Promise<T[]>): Promise<WardrobePage<T>> {
  const fingerprint = planningQueryFingerprint({ owner, family, ...conditions }), after = decodePlanningCursor(input.cursor, fingerprint);
  const values: unknown[] = [owner], where = ["t.owner_id=$1"];
  const add = (sql: string, value: unknown) => { values.push(value); where.push(sql.replaceAll("?", `$${values.length}`)); };
  if (input.status !== "all") add("r.status=?", input.status);
  for (const [sql, value] of filters) if (value !== undefined) add(sql, value);
  const total_count = Number((await tx.query<{ count: string }>(`SELECT count(*) FROM lp2.${table} t JOIN lp2.records r USING(owner_id,id) WHERE ${where.join(" AND ")}`, values)).rows[0].count);
  if (after) add("t.id>?::uuid", after);
  values.push(input.limit + 1);
  const ids = (await tx.query<{ id: string }>(`SELECT t.id FROM lp2.${table} t JOIN lp2.records r USING(owner_id,id) WHERE ${where.join(" AND ")} ORDER BY t.id LIMIT $${values.length}`, values)).rows;
  const items = await read(ids.slice(0, input.limit).map(row => row.id));
  return { items, total_count, has_more: ids.length > input.limit, next_cursor: ids.length > input.limit ? encodePlanningCursor(fingerprint, ids[input.limit - 1].id) : null };
}
export class Lp2OwnedItemService {
  constructor(private readonly store: Lp2Store) {}
  async createOwnedItem(owner: string, raw: unknown) {
    const input = parse(createOwnedItemInput, raw);
    return runCommand(this.store, owner, "owned_item.create", input, async tx => {
      await checkProof(tx, owner, input, null);
      assertRevisions(await wardrobeRefs(tx, owner, [input.purchase_line?.id ?? null]), input.expected_revisions);
      const id = await registerRecord(tx, owner, "owned_item");
      await tx.query("INSERT INTO lp2.owned_items(owner_id,id,name,note,item_kind,possession,disposed_on,acquired_on,location,purchase_line_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [owner, id, input.name, input.note, input.item_kind, input.possession, input.disposed_on, input.acquired_on, input.location, input.purchase_line?.id ?? null]);
      await writeExtensions(tx, owner, id, input);
      return { owned_item_id: id, refs: await wardrobeRefs(tx, owner, [id, input.purchase_line?.id ?? null]) };
    });
  }
  async correctOwnedItem(owner: string, raw: unknown) {
    const input = parse(correctOwnedItemInput, raw);
    return runCommand(this.store, owner, "owned_item.correct", input, async tx => {
      const row = await ownedItemRow(tx, owner, input.owned_item_id);
      if (row.status !== "active") fail("wardrobe_conflict", "取消済みの所有物は訂正できません。");
      await checkProof(tx, owner, input, row.purchase_line_id);
      assertRevisions(await wardrobeRefs(tx, owner, [row.id, row.purchase_line_id, input.purchase_line?.id ?? null]), input.expected_revisions);
      if (row.item_kind === "clothing" && input.item_kind !== "clothing") {
        const linked = (await tx.query("SELECT 1 FROM lp2.outfit_items i JOIN lp2.records r ON r.owner_id=i.owner_id AND r.id=i.outfit_id WHERE i.owner_id=$1 AND i.owned_item_id=$2 AND r.status='active' LIMIT 1", [owner, row.id])).rows;
        if (linked.length) fail("active_outfit_item", "先に使用中のコーディネートからこの服を外すか、コーディネートを取消してください。");
      }
      await tx.query("UPDATE lp2.owned_items SET name=$3,note=$4,item_kind=$5,possession=$6,disposed_on=$7,acquired_on=$8,location=$9,purchase_line_id=$10 WHERE owner_id=$1 AND id=$2", [owner, row.id, input.name, input.note, input.item_kind, input.possession, input.disposed_on, input.acquired_on, input.location, input.purchase_line?.id ?? null]);
      await writeExtensions(tx, owner, row.id, input); await bumpPlanning(tx, owner, row);
      return { owned_item_id: row.id, refs: await wardrobeRefs(tx, owner, [row.id, input.purchase_line?.id ?? null]) };
    });
  }
  async cancelOwnedItem(owner: string, raw: unknown) {
    const input = parse(ownedItemActionInput, raw);
    return runCommand(this.store, owner, "owned_item.cancel", input, async tx => {
      const row = await ownedItemRow(tx, owner, input.owned_item_id);
      assertRevisions(await wardrobeRefs(tx, owner, [row.id, row.purchase_line_id]), input.expected_revisions);
      await activeWardrobeRecord(tx, owner, row.id, "owned_item"); await bumpPlanning(tx, owner, row);
      await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, row.id]);
      return { owned_item_id: row.id, refs: await wardrobeRefs(tx, owner, [row.id, row.purchase_line_id]) };
    });
  }
  async getOwnedItem(owner: string, rawId: string, raw: unknown = {}) {
    const id = parse(uuid, rawId), query = parse(itemAgeQueryInput, raw);
    return this.store.read(owner, async tx => { const item = await readOwnedItem(tx, owner, id, query.as_of); return { item, refs: await wardrobeRefs(tx, owner, [id, item.purchase_line_id]) }; });
  }
  async listOwnedItems(owner: string, raw: unknown = {}) {
    const input = parse(ownedItemListInput, raw), { cursor: _cursor, limit: _limit, ...conditions } = input;
    return this.store.read(owner, tx => wardrobePage(tx, owner, "owned_item", "owned_items", input, conditions, [["position(lower(?) in lower(t.name))>0", input.q], ["t.item_kind=?", input.item_kind], ["t.possession=?", input.possession], ["t.location=?", input.location], ["t.purchase_line_id=?::uuid", input.purchase_line_id], ["EXISTS(SELECT 1 FROM lp2.clothing_details c WHERE c.owner_id=t.owner_id AND c.id=t.id AND c.purpose=?)", input.purpose], ["EXISTS(SELECT 1 FROM lp2.clothing_seasons s WHERE s.owner_id=t.owner_id AND s.owned_item_id=t.id AND s.season=?)", input.season]], ids => readOwnedItems(tx, owner, ids, input.as_of)));
  }
}
