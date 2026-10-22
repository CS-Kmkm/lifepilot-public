import type { CareDto, ClothingDto, ItemAvailabilityDto, OutfitDto, OwnedItemDto, WardrobePage, WardrobeRecordDto, WearDto } from "@/contracts/lp2-wardrobe";
import type { ReferenceTransactionDto } from "@/contracts/lp2-references";
import type { CommandResult, RecordRef } from "../api";
import type { DiffRow } from "../drafts";
import { domains, domainText, formatDate, formatYen, isLocalDate, isUuid, safeReturn, statusLabels, statuses, type Domain, type Status } from "../model";
import { canonicalZone, isValidTimezone } from "../zoned";

// Wardrobe read shapes, URLs, drafts and the exact Command payloads built from them. Pure: no
// fetch, no DOM. The contract is imported for types only: its schemas are server code.
export type { CareDto, ClothingDto, ItemAvailabilityDto, OutfitDto, OwnedItemDto, WardrobePage, WardrobeRecordDto, WearDto };
export type ItemKind = OwnedItemDto["item_kind"];
export type Possession = OwnedItemDto["possession"];
export type Season = ClothingDto["seasons"][number];
export type CareKind = CareDto["kind"];
export const itemKinds = ["clothing", "durable", "other"] as const satisfies readonly ItemKind[];
export const possessions = ["owned", "stored", "lent", "disposed"] as const satisfies readonly Possession[];
export const seasons = ["spring", "summer", "autumn", "winter", "all"] as const satisfies readonly Season[];
export const careKinds = ["wash", "repair", "cleaning", "other"] as const satisfies readonly CareKind[];
export const itemKindLabels: Record<ItemKind, string> = { clothing: "衣服", durable: "耐久品", other: "その他" };
export const itemKindHints: Record<ItemKind, string> = { clothing: "着る物。組合せと着用の記録に使えます", durable: "家具・家電・道具など長く使う物", other: "そのほかの持ち物" };
export const possessionLabels: Record<Possession, string> = { owned: "手元にある", stored: "保管中", lent: "貸出中", disposed: "処分済み" };
export const seasonLabels: Record<Season, string> = { spring: "春", summer: "夏", autumn: "秋", winter: "冬", all: "通年" };
export const careKindLabels: Record<CareKind, string> = { wash: "洗濯", repair: "修理", cleaning: "クリーニング", other: "その他の手入れ" };
export { statuses, statusLabels, type Status };

/** Detail reads: the record and the exact refs a Command on it must send as of this read. */
export interface ItemRead { item: OwnedItemDto; refs: RecordRef[] }
export interface OutfitRead { outfit: OutfitDto; refs: RecordRef[] }
export interface WearRead { wear: WearDto; refs: RecordRef[] }
export interface CareRead { care: CareDto; refs: RecordRef[] }
/** The rows of /api/lp2/purchases?id= this slice reads; the purchase UI owns the full shape. */
export interface PurchaseFacts {
  purchase: { id: string; title: string; purchased_on: string | null; status: string };
  lines: { id: string; purchase_id: string; product_id: string; status: string; quantity: number | null; amount: number; name: string; unit: string; product_kind: string }[];
  transactions: { id: string; purchase_id: string; kind: string; amount: number; status: string }[];
  refs: RecordRef[];
}

type WardrobeResult = CommandResult & Partial<Record<"owned_item_id" | "outfit_id" | "wear_id" | "care_id", unknown>>;
/** The id a wardrobe Command answers with, when it is a well-formed id. */
export function resultId(result: CommandResult, key: "owned_item_id" | "outfit_id" | "wear_id" | "care_id"): string | null {
  const value = (result as WardrobeResult)[key];
  return typeof value === "string" && isUuid(value) ? value : null;
}

// ---------- URLs ----------
function withQuery(path: string, params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") search.set(key, value);
  const text = search.toString();
  return text ? `${path}?${text}` : path;
}
export const listLimit = 30;
export const itemUrl = (id: string, asOf?: string) => withQuery("/api/lp2/owned-items", { id, as_of: asOf });
export const outfitUrl = (id: string) => withQuery("/api/lp2/outfits", { id });
export const wearUrl = (id: string) => withQuery("/api/lp2/wear", { id });
export const careUrl = (id: string) => withQuery("/api/lp2/care", { id });
export const activityUrl = (id: string) => withQuery("/api/lp2/activities", { id });
export const taskUrl = (id: string) => withQuery("/api/lp2/tasks", { id });
export const purchaseFactsUrl = (id: string) => withQuery("/api/lp2/purchases", { id });
export const transactionUrl = (id: string) => withQuery("/api/lp2/transactions", { id });
export const referenceListUrl = (kind: "purchase-history" | "transactions", period: { from: string; to: string }, undated: boolean) => withQuery(`/api/lp2/${kind}`, {
  status: "active", from: undated ? undefined : period.from, to: undated ? undefined : period.to, undated: undated ? "true" : undefined, limit: "30",
});

export interface ItemFilter { status: Status; q: string; kind: ItemKind | ""; possession: Possession | ""; location: string; purpose: string; season: Season | "" }
export interface OutfitFilter { status: Status; q: string }
export interface WearFilter { status: Status; from: string; to: string }
export interface CareFilter { status: Status; from: string; to: string; undated: boolean; kind: CareKind | ""; item: string }
export const emptyItemFilter: ItemFilter = { status: "active", q: "", kind: "", possession: "", location: "", purpose: "", season: "" };
export const emptyOutfitFilter: OutfitFilter = { status: "active", q: "" };
export const emptyWearFilter: WearFilter = { status: "active", from: "", to: "" };
export const emptyCareFilter: CareFilter = { status: "active", from: "", to: "", undated: false, kind: "", item: "" };
/** Only the keys each list Query accepts are sent; empty conditions are left out, never sent blank. */
export const itemListUrl = (f: ItemFilter, limit = listLimit) => withQuery("/api/lp2/owned-items", {
  status: f.status, q: f.q.trim() || undefined, item_kind: f.kind || undefined, possession: f.possession || undefined,
  season: f.season || undefined, purpose: f.purpose.trim() || undefined, location: f.location.trim() || undefined, limit: String(limit),
});
export const itemsOfLineUrl = (lineId: string) => withQuery("/api/lp2/owned-items", { status: "all", purchase_line_id: lineId, limit: String(listLimit) });
export const outfitListUrl = (f: OutfitFilter, limit = listLimit) => withQuery("/api/lp2/outfits", { status: f.status, q: f.q.trim() || undefined, limit: String(limit) });
export const wearListUrl = (f: WearFilter, limit = listLimit) => withQuery("/api/lp2/wear", { status: f.status, from: f.from || undefined, to: f.to || undefined, limit: String(limit) });
export const careListUrl = (f: CareFilter, limit = listLimit) => withQuery("/api/lp2/care", {
  status: f.status, from: f.undated ? undefined : f.from || undefined, to: f.undated ? undefined : f.to || undefined, undated: f.undated ? "true" : undefined,
  kind: f.kind || undefined, owned_item_id: f.item || undefined, limit: String(limit),
});
export const timelineUrl = (from: string, to: string, tz: string) => withQuery("/api/lp2/timeline", { from, to, tz, status: "active", limit: "50" });
export const taskListUrl = (state: string) => withQuery("/api/lp2/tasks", { status: "active", state: state || undefined, limit: "50" });
export const resourcesUrl = (from: string, to: string, tz: string) => withQuery("/api/lp2/resources", { from, to, tz, limit: "100" });
/** The longest period the timeline and resources Queries accept. */
export const maximumPeriodDays = 366;

// ---------- Workspace URL state ----------
export const tabs = ["items", "outfits", "wear", "care"] as const;
export type Tab = typeof tabs[number];
export const tabLabels: Record<Tab, string> = { items: "持ち物", outfits: "組合せ", wear: "着用", care: "手入れ" };
export const createKinds = ["item", "outfit", "wear", "care"] as const;
export type CreateKind = typeof createKinds[number];
export interface Workspace { tab: Tab; items: ItemFilter; outfits: OutfitFilter; wear: WearFilter; care: CareFilter }
export const emptyWorkspace: Workspace = { tab: "items", items: emptyItemFilter, outfits: emptyOutfitFilter, wear: emptyWearFilter, care: emptyCareFilter };
const oneOf = <T extends string>(values: readonly T[], value: string | null): T | null => value !== null && (values as readonly string[]).includes(value) ? value as T : null;
const textValue = (value: string | null) => value !== null && value.trim().length > 0 && value.trim().length <= 100 && !value.includes("\0") ? value.trim() : null;
/**
 * The list conditions of /domains/wardrobe. Every key has its own family prefix, so the shared view
 * state (period, zone, Domains, status) never changes with a list condition and changing a tab or
 * condition keeps the page, and any open input, mounted. Unreadable values fall back and are reported.
 */
export function readWorkspace(get: (key: string) => string | null): { workspace: Workspace; notices: string[] } {
  const notices: string[] = [];
  const pick = <T extends string>(key: string, values: readonly T[], fallback: T | ""): T | "" => {
    const raw = get(key);
    if (raw === null) return fallback;
    const value = oneOf(values, raw);
    if (value === null) notices.push("分からない一覧の条件は外しました。");
    return value ?? fallback;
  };
  const text = (key: string) => { const raw = get(key); const value = textValue(raw); if (raw !== null && value === null) notices.push("分からない一覧の条件は外しました。"); return value ?? ""; };
  const date = (key: string) => { const raw = get(key); if (raw === null) return ""; if (isLocalDate(raw)) return raw; notices.push("日付の条件を確認できないため外しました。"); return ""; };
  const status = (key: string) => (pick(key, statuses, "active") || "active") as Status;
  const tab = (pick("tab", tabs, "items") || "items") as Tab;
  let wear: WearFilter = { status: status("wstatus"), from: date("wfrom"), to: date("wto") };
  if (wear.from && wear.to && wear.from > wear.to) { notices.push("着用の期間を確認できないため外しました。"); wear = { ...wear, from: "", to: "" }; }
  let care: CareFilter = { status: status("cstatus"), from: date("cfrom"), to: date("cto"), undated: get("cundated") === "true", kind: pick("ckind", careKinds, ""), item: "" };
  const item = get("citem");
  if (item !== null) { if (isUuid(item)) care.item = item.toLowerCase(); else notices.push("所有物の条件を確認できないため外しました。"); }
  if ((care.from && care.to && care.from > care.to) || (care.undated && (care.from || care.to))) { notices.push("手入れの期間を確認できないため外しました。"); care = { ...care, from: "", to: "" }; }
  return {
    workspace: {
      tab,
      items: { status: status("istatus"), q: text("iq"), kind: pick("ikind", itemKinds, ""), possession: pick("ipos", possessions, ""), location: text("iloc"), purpose: text("ipurpose"), season: pick("iseason", seasons, "") },
      outfits: { status: status("ostatus"), q: text("oq") },
      wear, care,
    },
    notices: [...new Set(notices)],
  };
}
export function workspaceQuery(w: Workspace, tz: string, extra: Record<string, string | undefined> = {}): string {
  const params = new URLSearchParams({ tz });
  const set = (key: string, value: string | undefined | false, fallback = "") => { if (value && value !== fallback) params.set(key, value); };
  set("tab", w.tab, "items");
  set("istatus", w.items.status, "active"); set("iq", w.items.q); set("ikind", w.items.kind); set("ipos", w.items.possession); set("iloc", w.items.location); set("ipurpose", w.items.purpose); set("iseason", w.items.season);
  set("ostatus", w.outfits.status, "active"); set("oq", w.outfits.q);
  set("wstatus", w.wear.status, "active"); set("wfrom", w.wear.from); set("wto", w.wear.to);
  set("cstatus", w.care.status, "active"); set("cfrom", w.care.from); set("cto", w.care.to); set("cundated", w.care.undated && "true"); set("ckind", w.care.kind); set("citem", w.care.item);
  for (const [key, value] of Object.entries(extra)) if (value !== undefined) params.set(key, value);
  return params.toString();
}
export const workspaceHref = (tz: string, w: Partial<Workspace> = {}, extra?: Record<string, string | undefined>) => `/domains/wardrobe?${workspaceQuery({ ...emptyWorkspace, ...w }, tz, extra)}`;
const detailPaths = { owned_item: "owned-item", outfit: "outfit", wear: "wear", care: "care" } as const;
export type WardrobeType = keyof typeof detailPaths;
export const recordHref = (type: WardrobeType, id: string, tz: string, returnTo?: string) => withQuery(`/records/${detailPaths[type]}/${id}`, { tz, return: returnTo });
export const activityHref = (id: string, tz: string, returnTo?: string) => withQuery(`/records/activity/${id}`, { tz, return: returnTo });
export const purchaseHref = (id: string, tz: string, returnTo?: string) => withQuery(`/records/purchase/${id}`, { tz, return: returnTo });
/** The shared Task detail route is supplied by the planning slice at integration. */
export const taskHref = (id: string, tz: string, returnTo?: string): string => withQuery(`/records/task/${encodeURIComponent(id)}`, { tz, return: returnTo });

const uuidPattern = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const wardrobePath = new RegExp(`^(/domains/wardrobe|/records/(owned-item|outfit|wear|care)/${uuidPattern})$`);
/**
 * A back target: a shared LP2 path (safeReturn) or a wardrobe path, whose query is rebuilt from
 * validated state, so no external origin, scheme or unknown parameter survives.
 */
export function wardrobeReturn(raw: string | null | undefined, now: Date): string | null {
  if (typeof raw !== "string" || raw.length > 1000 || !raw.startsWith("/") || raw.startsWith("//") || /[\\\s]/.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw, "http://lp2.invalid"); } catch { return null; }
  if (url.origin !== "http://lp2.invalid") return null;
  if (!wardrobePath.test(url.pathname)) return safeReturn(raw, now);
  const rawZone = url.searchParams.get("tz");
  const tz = rawZone && isValidTimezone(rawZone) ? rawZone : "Asia/Tokyo";
  if (url.pathname === "/domains/wardrobe") return `/domains/wardrobe?${workspaceQuery(readWorkspace(key => url.searchParams.get(key)).workspace, tz)}`;
  return withQuery(url.pathname, { tz });
}

// ---------- Display ----------
export const dateText = (date: string | null, unknown = "不明") => date ? formatDate(date) : unknown;
const kindPart = (item: { item_kind: ItemKind }) => itemKindLabels[item.item_kind];
/** The facts a choice rests on: record status, kind and physical possession, each named. */
export interface PickedItem { id: string; type: "owned_item"; name: string; item_kind: ItemKind; possession: Possession; status: string; revision: number }
export const pickedOf = (item: ItemAvailabilityDto | OwnedItemDto): PickedItem => ({ id: item.id, type: "owned_item", name: item.name, item_kind: item.item_kind, possession: item.possession, status: item.status, revision: item.revision });
export const itemRef = (item: PickedItem): RecordRef => ({ type: "owned_item", id: item.id, revision: item.revision });
export type Purpose = "outfit" | "wear" | "care";
/**
 * Whether an item can be newly chosen, as the Commands decide it: a cancelled record never; an
 * Outfit takes active clothing that is not disposed; a Wear takes active clothing and a Care any
 * active item, lent or disposed ones only as an explicitly confirmed past record.
 */
export function eligibility(item: PickedItem, purpose: Purpose): { selectable: boolean; historical: boolean; reason: string | null } {
  if (item.status !== "active") return { selectable: false, historical: false, reason: "記録を取消済み" };
  if (purpose !== "care" && item.item_kind !== "clothing") return { selectable: false, historical: false, reason: `${kindPart(item)}（衣服ではありません）` };
  if (purpose === "outfit") return item.possession === "disposed" ? { selectable: false, historical: false, reason: "処分済みの服は新しく加えられません" } : { selectable: true, historical: false, reason: item.possession === "lent" ? "貸出中" : null };
  if (item.possession === "lent" || item.possession === "disposed") return { selectable: true, historical: true, reason: `${possessionLabels[item.possession]}（過去の実績としてだけ記録できます）` };
  return { selectable: true, historical: false, reason: null };
}
/** Current state of an item as shown beside a member or snapshot. */
export function currentText(item: ItemAvailabilityDto | PickedItem): string {
  const parts = [possessionLabels[item.possession]];
  if (item.status !== "active") parts.unshift("記録を取消済み");
  if (item.item_kind !== "clothing") parts.push(`今は${kindPart(item)}`);
  return parts.join("・");
}
/** Wear availability exactly as the read gives it (available), with the reason when it is false. */
export const wearAvailability = (item: ItemAvailabilityDto) => { const check = eligibility(pickedOf(item), "wear"); return check.selectable && check.historical ? `過去の実績としてだけ記録できます（${currentText(item)}）` : item.available ? "着用に選べます" : `今は着用に選べません（${currentText(item)}）`; };

// ---------- Refs ----------
/** One ref per record, the last read winning, in id order: the exact union a replacement sends. */
export function unionRefs(...lists: readonly (readonly (RecordRef | null | undefined)[])[]): RecordRef[] {
  const byId = new Map<string, RecordRef>();
  for (const list of lists) for (const ref of list) if (ref) byId.set(ref.id, { type: ref.type, id: ref.id, revision: ref.revision });
  return [...byId.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
export const refOf = (refs: readonly RecordRef[], id: string | null | undefined): RecordRef | null => id ? refs.find(ref => ref.id === id) ?? null : null;
export const recordRefOf = (record: WardrobeRecordDto): RecordRef => ({ type: record.type, id: record.id, revision: record.revision });

// ---------- Draft tracking ----------
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/**
 * A correction draft beside the values it started from. edited names the fields the person
 * changed away from origin; it persists through a recompare, so returning to the input stays
 * dirty and only those fields keep the typed value while every other field takes the latest read.
 */
export interface Tracked<D> { origin: D; draft: D; edited: readonly (keyof D)[] }
export const track = <D>(origin: D): Tracked<D> => ({ origin, draft: origin, edited: [] });
export function edit<D, K extends keyof D>(tracked: Tracked<D>, field: K, value: D[K]): Tracked<D> {
  const draft = { ...tracked.draft, [field]: value };
  const changed = !same(value, tracked.origin[field]);
  const edited = changed ? (tracked.edited.includes(field) ? tracked.edited : [...tracked.edited, field]) : tracked.edited.filter(key => key !== field);
  return { ...tracked, draft, edited };
}
/** Recompare against a newer read: untouched fields take the latest value, edited ones keep the typed value. */
export function rebaseTracked<D>(tracked: Tracked<D>, latest: D): Tracked<D> {
  const draft = { ...latest };
  for (const field of tracked.edited) draft[field] = tracked.draft[field];
  return { origin: latest, draft, edited: tracked.edited };
}
export const dirtyOf = <D>(tracked: Tracked<D> | null) => tracked !== null && tracked.edited.length > 0;

// ---------- Field checks ----------
const codePoints = (value: string) => [...value].length;
export const maximumNameLength = 500, maximumNoteLength = 10000, maximumAttributeLength = 100, maximumImages = 10, maximumMembers = 50;
export function checkName(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return "名前を入力してください。";
  return codePoints(trimmed) > maximumNameLength || trimmed.includes("\0") ? `名前は${maximumNameLength}文字以内で入力してください。` : null;
}
export const checkNote = (value: string) => value.length > maximumNoteLength || value.includes("\0") ? `メモは${maximumNoteLength}文字以内で入力してください。` : null;
const checkAttribute = (value: string, label: string) => codePoints(value.trim()) > maximumAttributeLength || value.includes("\0") ? `${label}は${maximumAttributeLength}文字以内で入力してください。` : null;
const attributeOf = (value: string) => value.trim() ? value.trim() : null;
/** The server's own image rule: http(s), a host, no whitespace or control characters, at most 2048 characters. */
export function isImageUrl(value: string): boolean {
  if (value.length > 2048 || !/^https?:\/\/[^/\s]+/.test(value) || /[\u0000- ]/.test(value)) return false;
  try { new URL(value); return true; } catch { return false; }
}
export const imageLines = (text: string) => text.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);

// ---------- Owned item ----------
/** An acquisition proof as shown: a durable PurchaseLine with the purchase and Product it belongs to. */
export interface ProofChoice { lineId: string; purchaseId: string; purchaseTitle: string; purchasedOn: string | null; productName: string; lineStatus: string; purchaseStatus: string; amount: number | null; quantity: number | null; unit: string | null; refs: RecordRef[] }
export const proofOf = (item: OwnedItemDto): ProofChoice | null => item.purchase_proof && {
  lineId: item.purchase_proof.line.id, purchaseId: item.purchase_proof.purchase.id, purchaseTitle: item.purchase_proof.purchase.title, purchasedOn: item.purchase_proof.purchase.purchased_on,
  productName: item.purchase_proof.product.name, lineStatus: item.purchase_proof.line.status, purchaseStatus: item.purchase_proof.purchase.status, amount: null, quantity: null, unit: null, refs: [],
};
export const proofText = (proof: ProofChoice | null) => proof ? `購入「${proof.purchaseTitle}」（${dateText(proof.purchasedOn, "購入日不明")}）の明細「${proof.productName}」${proof.lineStatus !== "active" || proof.purchaseStatus !== "active" ? "・取消済み" : ""}` : "なし";
export interface ItemDraft {
  name: string; note: string; item_kind: ItemKind; possession: Possession; disposed_on: string; acquired_on: string; location: string; proof: ProofChoice | null;
  category: string; colors: string; size: string; material: string; purpose: string; seasons: Season[]; images: string; domains: Domain[];
  /** The person's explicit consent that clothing attributes are erased by a change of kind. */
  clearClothing: boolean;
}
export const emptyItemDraft = (): ItemDraft => ({ name: "", note: "", item_kind: "clothing", possession: "owned", disposed_on: "", acquired_on: "", location: "", proof: null,
  category: "", colors: "", size: "", material: "", purpose: "", seasons: [], images: "", domains: [], clearClothing: false });
export function itemDraftOf(item: OwnedItemDto): ItemDraft {
  const c = item.clothing;
  return { name: item.name, note: item.note, item_kind: item.item_kind, possession: item.possession, disposed_on: item.disposed_on ?? "", acquired_on: item.acquired_on ?? "", location: item.location ?? "",
    proof: proofOf(item), category: c?.category ?? "", colors: c?.colors ?? "", size: c?.size ?? "", material: c?.material ?? "", purpose: c?.purpose ?? "",
    seasons: [...(c?.seasons ?? [])], images: item.images.join("\n"), domains: [...item.domains], clearClothing: false };
}
export const clothingAttributes = ["category", "colors", "size", "material", "purpose"] as const;
export const attributeLabels: Record<typeof clothingAttributes[number], string> = { category: "分類", colors: "色", size: "サイズ", material: "素材", purpose: "用途" };
export interface ItemContent {
  name: string; note: string; item_kind: ItemKind; possession: Possession; disposed_on: string | null; acquired_on: string | null; location: string | null;
  proof: ProofChoice | null; clothing: ClothingDto | null; images: string[]; domains: Domain[];
}
export type ItemErrors = Partial<Record<"name" | "note" | "disposed_on" | "acquired_on" | "location" | "clothing" | "images" | "clear" | "proof", string>>;
const hasClothing = (c: ClothingDto | null | undefined) => !!c && (clothingAttributes.some(key => c[key] !== null) || c.seasons.length > 0);
/**
 * Validated content of an item form. A kind other than clothing sends no clothing attributes; when
 * the stored item has any, erasing them needs the explicit clearClothing consent. A possession other
 * than disposed sends no disposal date.
 */
export function buildItem(draft: ItemDraft, stored: OwnedItemDto | null): { ok: true; value: ItemContent } | { ok: false; errors: ItemErrors } {
  const errors: ItemErrors = {};
  const name = checkName(draft.name); if (name) errors.name = name;
  const note = checkNote(draft.note); if (note) errors.note = note;
  if (draft.acquired_on && !isLocalDate(draft.acquired_on)) errors.acquired_on = "取得日は1980-01-01から2199-12-31の日付で入力するか、空欄（不明）にしてください。";
  const disposed = draft.possession === "disposed";
  if (disposed && draft.disposed_on && !isLocalDate(draft.disposed_on)) errors.disposed_on = "処分日は1980-01-01から2199-12-31の日付で入力するか、空欄（不明）にしてください。";
  if (disposed && draft.disposed_on && draft.acquired_on && !errors.acquired_on && !errors.disposed_on && draft.acquired_on > draft.disposed_on) errors.disposed_on = "処分日は取得日以降にしてください。";
  const location = checkAttribute(draft.location, "場所"); if (location) errors.location = location;
  const clothing = draft.item_kind === "clothing";
  if (clothing) for (const key of clothingAttributes) { const error = checkAttribute(draft[key], attributeLabels[key]); if (error) { errors.clothing = error; break; } }
  if (!clothing && hasClothing(stored?.clothing) && !draft.clearClothing) errors.clear = "衣服以外にすると、記録した衣服の属性（分類・色・サイズ・素材・用途・季節）は消えます。確認の欄にチェックしてください。";
  const images = imageLines(draft.images);
  if (images.length > maximumImages) errors.images = `画像のURLは${maximumImages}件までです。`;
  else if (images.some(url => !isImageUrl(url))) errors.images = "画像はhttp://またはhttps://で始まるURLを1行に1件ずつ入力してください。";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: {
    name: draft.name.trim(), note: draft.note, item_kind: draft.item_kind, possession: draft.possession,
    disposed_on: disposed && draft.disposed_on ? draft.disposed_on : null, acquired_on: draft.acquired_on || null, location: attributeOf(draft.location), proof: draft.proof,
    clothing: clothing ? { category: attributeOf(draft.category), colors: attributeOf(draft.colors), size: attributeOf(draft.size), material: attributeOf(draft.material), purpose: attributeOf(draft.purpose), seasons: seasons.filter(season => draft.seasons.includes(season)) } : null,
    images, domains: domains.filter(domain => draft.domains.includes(domain)),
  } };
}
/** The stored item as content, for a before/after comparison of exactly what a correction sends. */
export function itemContentOf(item: OwnedItemDto): ItemContent {
  return { name: item.name, note: item.note, item_kind: item.item_kind, possession: item.possession, disposed_on: item.disposed_on, acquired_on: item.acquired_on, location: item.location,
    proof: proofOf(item), clothing: item.clothing && { ...item.clothing, seasons: seasons.filter(season => item.clothing!.seasons.includes(season)) }, images: [...item.images], domains: domains.filter(domain => item.domains.includes(domain)) };
}
/** Every field a create or correction sends: a correction omits none, and clears with null or []. */
const itemFields = (c: ItemContent, line: RecordRef | null) => ({
  name: c.name, note: c.note, item_kind: c.item_kind, possession: c.possession, disposed_on: c.disposed_on, acquired_on: c.acquired_on, location: c.location,
  purchase_line: line, clothing: c.clothing, images: c.images, domains: c.domains,
});
export const itemCreatePayload = (key: string, c: ItemContent, line: RecordRef | null) => ({ operation_key: key, ...itemFields(c, line), expected_revisions: line ? [line] : [] });
export const itemCorrectPayload = (key: string, c: ItemContent, id: string, line: RecordRef | null, expected: RecordRef[]) => ({ operation_key: key, ...itemFields(c, line), owned_item_id: id, expected_revisions: expected });
export const itemCancelPayload = (key: string, id: string, expected: RecordRef[]) => ({ operation_key: key, owned_item_id: id, expected_revisions: expected });
const clothingText = (c: ClothingDto | null) => !c ? "なし（衣服ではありません）" : [
  ...clothingAttributes.map(key => `${attributeLabels[key]}: ${c[key] ?? "未記録"}`), `季節: ${c.seasons.length ? c.seasons.map(season => seasonLabels[season]).join("・") : "未記録"}`,
].join("、");
const possessionText = (c: { possession: Possession; disposed_on: string | null }) => c.possession === "disposed" ? `処分済み（処分日: ${dateText(c.disposed_on)}）` : possessionLabels[c.possession];
const row = (label: string, before: string, after: string, changed: boolean): DiffRow => ({ label, before, after, changed });
/** Before/after rows of an item correction; changed compares the values that are sent. */
export function itemDiffRows(before: ItemContent, after: ItemContent): DiffRow[] {
  return [
    row("名前", before.name, after.name, before.name !== after.name),
    row("種類", itemKindLabels[before.item_kind], itemKindLabels[after.item_kind], before.item_kind !== after.item_kind),
    row("物の状態", possessionText(before), possessionText(after), before.possession !== after.possession || before.disposed_on !== after.disposed_on),
    row("取得日", dateText(before.acquired_on), dateText(after.acquired_on), before.acquired_on !== after.acquired_on),
    row("取得元", proofText(before.proof), proofText(after.proof), (before.proof?.lineId ?? null) !== (after.proof?.lineId ?? null)),
    row("場所", before.location ?? "未記録", after.location ?? "未記録", before.location !== after.location),
    row("衣服の属性", clothingText(before.clothing), clothingText(after.clothing), !same(before.clothing, after.clothing)),
    row("画像のURL", before.images.length ? before.images.join("\n") : "なし", after.images.length ? after.images.join("\n") : "なし", !same(before.images, after.images)),
    row("領域", domainText(before.domains), domainText(after.domains), !same(before.domains, after.domains)),
    row("メモ", before.note || "なし", after.note || "なし", before.note !== after.note),
  ];
}

// ---------- Outfit ----------
export interface OutfitDraft { name: string; note: string }
export const outfitDraftOf = (outfit: OutfitDto): OutfitDraft => ({ name: outfit.name, note: outfit.note });
export function buildOutfit(draft: OutfitDraft): { ok: true; value: OutfitDraft } | { ok: false; errors: Partial<Record<"name" | "note", string>> } {
  const name = checkName(draft.name), note = checkNote(draft.note);
  if (name || note) return { ok: false, errors: { ...(name ? { name } : {}), ...(note ? { note } : {}) } };
  return { ok: true, value: { name: draft.name.trim(), note: draft.note } };
}
export const outfitDiffRows = (before: OutfitDraft, after: OutfitDraft): DiffRow[] => [
  row("名前", before.name, after.name, before.name !== after.name), row("メモ", before.note || "なし", after.note || "なし", before.note !== after.note),
];
const byId = (refs: RecordRef[]) => [...refs].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
export const outfitCreatePayload = (key: string, c: OutfitDraft, items: RecordRef[]) => ({ operation_key: key, name: c.name, note: c.note, items: byId(items), expected_revisions: byId(items) });
export const outfitCorrectPayload = (key: string, c: OutfitDraft, id: string, expected: RecordRef[]) => ({ operation_key: key, outfit_id: id, name: c.name, note: c.note, expected_revisions: expected });
export const outfitItemsPayload = (key: string, id: string, items: RecordRef[], expected: RecordRef[]) => ({ operation_key: key, outfit_id: id, items: byId(items), expected_revisions: expected });
export const outfitCancelPayload = (key: string, id: string, expected: RecordRef[]) => ({ operation_key: key, outfit_id: id, expected_revisions: expected });

// ---------- Evidence ----------
export interface ActivityChoice { id: string; title: string; detail: string; status: string; revision: number }
export interface TaskChoice { id: string; title: string; detail: string; status: string; revision: number }
export interface TransactionChoice { id: string; purchaseId: string | null; title: string; detail: string; status: string; revision: number }
export const transactionChoiceOf = (entry: ReferenceTransactionDto): TransactionChoice => ({ id: entry.id, purchaseId: entry.purchase_id, title: entry.title ?? "購入に関連しない取引",
  detail: `${({ income: "収入", expense: "支払い", transfer: "振替", refund: "返金" } as const)[entry.kind]} ${formatYen(entry.amount)}・${dateText(entry.purchased_on, "購入日不明")}`, status: entry.status, revision: entry.revision });
export const evidenceText = (choice: { title: string; status: string } | null) => choice ? `${choice.title}${choice.status === "active" ? "" : "（取消済み）"}` : "なし";
/** Late metadata may improve a label only for the exact retained identity and revision. */
export function evidencePresentation<T extends { id: string; revision: number }>(choice: T | null, live: T | null): T | null {
  return choice && live && choice.id === live.id && choice.revision === live.revision ? { ...choice, ...live } : choice;
}

// ---------- Wear ----------
export interface OutfitChoice { id: string; name: string; revision: number; status: string; members: PickedItem[] }
export interface WearDraft {
  worn_on: string; timezone: string; note: string; activity: ActivityChoice | null;
  /** keep is a correction that leaves the stored snapshot exactly as it is. */
  action: "keep" | "replace"; mode: "items" | "outfit"; items: PickedItem[]; outfit: OutfitChoice | null; include_unavailable: boolean;
}
export const emptyWearDraft = (date: string, timezone: string, action: "keep" | "replace" = "replace"): WearDraft =>
  ({ worn_on: date, timezone, note: "", activity: null, action, mode: "items", items: [], outfit: null, include_unavailable: false });
export function wearDraftOf(wear: WearDto, activity: ActivityChoice | null): WearDraft {
  return { worn_on: wear.worn_on, timezone: wear.timezone, note: wear.note, activity, action: "keep", mode: "items", items: [], outfit: null, include_unavailable: false };
}
export type WearErrors = Partial<Record<"worn_on" | "timezone" | "note" | "selection" | "include_unavailable", string>>;
/** The garments a draft's new selection names: the chosen items, or the complete current set of the chosen Outfit. */
export const selectedGarments = (draft: WearDraft) => draft.mode === "outfit" ? draft.outfit?.members ?? [] : draft.items;
const historicalSet = (items: readonly PickedItem[], purpose: "wear" | "care") => items.filter(item => eligibility(item, purpose).historical)
  .map(item => `${item.id}:${item.revision}:${item.possession}`).sort().join("|");
/** Consent belongs to the exact historical selection, and expires when that selection changes. */
export function resetWearConsent(before: WearDraft, next: WearDraft): WearDraft {
  const previous = before.action === "replace" ? historicalSet(selectedGarments(before), "wear") : "";
  const following = next.action === "replace" ? historicalSet(selectedGarments(next), "wear") : "";
  return { ...next, include_unavailable: !!following && previous === following && next.include_unavailable };
}
export function checkWear(draft: WearDraft): WearErrors {
  const errors: WearErrors = {};
  if (!isLocalDate(draft.worn_on)) errors.worn_on = "着用日を1980-01-01から2199-12-31の日付で入力してください。";
  if (!isValidTimezone(draft.timezone)) errors.timezone = "タイムゾーンをAsia/Tokyoのような地域名で入力してください。";
  const note = checkNote(draft.note); if (note) errors.note = note;
  if (draft.action === "replace") {
    const garments = selectedGarments(draft);
    if (draft.mode === "outfit" && !draft.outfit) errors.selection = "組合せを選んでください。";
    else if (!garments.length) errors.selection = draft.mode === "outfit" ? "この組合せには服がありません。服を直接選んでください。" : "着用した服を1点以上選んでください。";
    else if (garments.length > maximumMembers) errors.selection = `一度に記録できる服は${maximumMembers}点までです。`;
    else {
      const blocked = garments.filter(item => !eligibility(item, "wear").selectable);
      if (blocked.length) errors.selection = `着用に選べない物が含まれています: ${blocked.map(item => `${item.name}（${eligibility(item, "wear").reason}）`).join("、")}`;
      else if (garments.some(item => eligibility(item, "wear").historical) && !draft.include_unavailable) errors.include_unavailable = "貸出中・処分済みの服を含めるには、過去の実績として記録することを確認してください。";
    }
  }
  return errors;
}
/** The selection a wear Command sends: item refs, or the Outfit ref with its complete current member refs. */
export function wearSelection(draft: WearDraft, outfit: RecordRef | null, items: RecordRef[]) {
  return draft.mode === "outfit" && outfit ? { kind: "outfit" as const, outfit, items: byId(items) } : { kind: "items" as const, items: byId(items) };
}
export const wearCreatePayload = (key: string, draft: WearDraft, selection: ReturnType<typeof wearSelection>, activity: RecordRef | null, expected: RecordRef[]) => ({
  operation_key: key, worn_on: draft.worn_on, timezone: draft.timezone, note: draft.note, activity, include_unavailable: draft.include_unavailable && selectedGarments(draft).some(item => eligibility(item, "wear").historical), selection, expected_revisions: expected,
});
export const wearCorrectPayload = (key: string, id: string, draft: WearDraft, selection: ReturnType<typeof wearSelection> | null, activity: RecordRef | null, expected: RecordRef[]) => ({
  operation_key: key, wear_id: id, worn_on: draft.worn_on, timezone: draft.timezone, note: draft.note, activity,
  include_unavailable: selection ? draft.include_unavailable && selectedGarments(draft).some(item => eligibility(item, "wear").historical) : false, selection: selection ? { action: "replace" as const, selection } : { action: "keep" as const }, expected_revisions: expected,
});
export const wearCancelPayload = (key: string, id: string, expected: RecordRef[]) => ({ operation_key: key, wear_id: id, expected_revisions: expected });
export const sameZone = (a: string, b: string) => canonicalZone(a) === canonicalZone(b);

// ---------- Care ----------
export interface CareDraft {
  item: PickedItem | null; kind: CareKind; performed_on: string; date_unknown: boolean; timezone: string; note: string;
  task: TaskChoice | null; activity: ActivityChoice | null; transaction: TransactionChoice | null; include_unavailable: boolean;
}
export const emptyCareDraft = (date: string, timezone: string): CareDraft =>
  ({ item: null, kind: "wash", performed_on: date, date_unknown: false, timezone, note: "", task: null, activity: null, transaction: null, include_unavailable: false });
export function resetCareConsent(before: CareDraft, next: CareDraft): CareDraft {
  const previous = historicalSet(before.item ? [before.item] : [], "care"), following = historicalSet(next.item ? [next.item] : [], "care");
  return { ...next, include_unavailable: !!following && previous === following && next.include_unavailable };
}
export type CareErrors = Partial<Record<"item" | "performed_on" | "timezone" | "note" | "include_unavailable", string>>;
/** priorItem is the item a correction started with: keeping it is never a new choice. */
export function checkCare(draft: CareDraft, priorItem: string | null): CareErrors {
  const errors: CareErrors = {};
  if (!draft.item) errors.item = "手入れした物を選んでください。";
  else if (draft.item.id !== priorItem) {
    const check = eligibility(draft.item, "care");
    if (!check.selectable) errors.item = `この物は新しく選べません（${check.reason}）。`;
    else if (check.historical && !draft.include_unavailable) errors.include_unavailable = "貸出中・処分済みの物の手入れを記録するには、過去の実績として記録することを確認してください。";
  }
  if (!draft.date_unknown && !isLocalDate(draft.performed_on)) errors.performed_on = "実施日を1980-01-01から2199-12-31の日付で入力するか、「日付が分からない」を選んでください。";
  if (!isValidTimezone(draft.timezone)) errors.timezone = "タイムゾーンをAsia/Tokyoのような地域名で入力してください。";
  const note = checkNote(draft.note); if (note) errors.note = note;
  return errors;
}
export interface CareRefs { item: RecordRef; task: RecordRef | null; activity: RecordRef | null; transaction: RecordRef | null }
const careFields = (draft: CareDraft, refs: CareRefs) => ({
  owned_item: refs.item, kind: draft.kind, performed_on: draft.date_unknown ? null : draft.performed_on, timezone: draft.timezone, note: draft.note,
  task: refs.task, activity: refs.activity, transaction: refs.transaction, include_unavailable: draft.include_unavailable,
});
export const careCreatePayload = (key: string, draft: CareDraft, refs: CareRefs, expected: RecordRef[]) => ({ operation_key: key, ...careFields(draft, refs), expected_revisions: expected });
export const careCorrectPayload = (key: string, id: string, draft: CareDraft, refs: CareRefs, expected: RecordRef[]) => ({ operation_key: key, care_id: id, ...careFields(draft, refs), expected_revisions: expected });
export const careCancelPayload = (key: string, id: string, expected: RecordRef[]) => ({ operation_key: key, care_id: id, expected_revisions: expected });
export const careDateText = (date: string | null) => date ? formatDate(date) : "実施日不明";
