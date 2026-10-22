import { z } from "zod";
import { domainList, title } from "../lp2/fields";
import { expectedRevisions, operationKey, recordRef, text, uuid } from "../lp2/kernel";
import { canonicalTimezone, checkLocalDate } from "../lp2/time";
import type { Domain, RecordRef } from "../lp2/types";

export const itemKinds = ["clothing", "durable", "other"] as const;
export const possessions = ["owned", "stored", "lent", "disposed"] as const;
export const seasons = ["spring", "summer", "autumn", "winter", "all"] as const;
export const careKinds = ["wash", "repair", "cleaning", "other"] as const;
export const wardrobeDate = z.string().max(10).transform(checkLocalDate);
export const wardrobeZone = z.string().max(64).transform(canonicalTimezone);
export const wardrobeNote = z.string().max(10000).refine(v => !v.includes("\0"));
export const attribute = z.string().trim().min(1).refine(v => [...v].length <= 100 && !v.includes("\0")).nullable();
// Validate the original bytes: z.url() alone normalizes input before refinements.
export const imageUrl = z.string().max(2048).refine(v => /^https?:\/\/[^/\s]+/.test(v) && !/[\u0000-\u0020]/.test(v) && z.url().safeParse(v).success);
export const clothingInput = z.object({ category: attribute, colors: attribute, size: attribute, material: attribute, purpose: attribute, seasons: z.array(z.enum(seasons)).max(5).transform(v => [...new Set(v)].sort()) }).strict();
export const ownedItemRef = recordRef.extend({ type: z.literal("owned_item") });
export const outfitRef = recordRef.extend({ type: z.literal("outfit") });
const purchaseLineRef = recordRef.extend({ type: z.literal("purchase_line") });
const activityRef = recordRef.extend({ type: z.literal("activity") });
const taskRef = recordRef.extend({ type: z.literal("task") });
const transactionRef = recordRef.extend({ type: z.literal("transaction") });
const key = { operation_key: operationKey }, expected = { expected_revisions: expectedRevisions };
const nullableDate = wardrobeDate.nullable();
const itemFields = { name: title, note: wardrobeNote, item_kind: z.enum(itemKinds), possession: z.enum(possessions), disposed_on: nullableDate, acquired_on: nullableDate, location: attribute, purchase_line: purchaseLineRef.nullable(), clothing: clothingInput.nullable(), images: z.array(imageUrl).max(10), domains: domainList };
const validItem = (v: { item_kind: string; clothing: unknown; possession: string; disposed_on: string | null; acquired_on: string | null }) => (v.item_kind === "clothing" || v.clothing === null) && (v.possession === "disposed" || v.disposed_on === null) && !(v.acquired_on && v.disposed_on && v.acquired_on > v.disposed_on);
export const createOwnedItemInput = z.object({ ...key, ...itemFields, note: wardrobeNote.default(""), item_kind: z.enum(itemKinds).default("clothing"), possession: z.enum(possessions).default("owned"), disposed_on: nullableDate.default(null), acquired_on: nullableDate.default(null), location: attribute.default(null), purchase_line: purchaseLineRef.nullable().default(null), clothing: clothingInput.nullable().default(null), images: z.array(imageUrl).max(10).default([]), domains: domainList.default([]), expected_revisions: expectedRevisions.default([]) }).strict().refine(validItem);
export const correctOwnedItemInput = z.object({ ...key, ...itemFields, owned_item_id: uuid, ...expected }).strict().refine(validItem);
export const ownedItemActionInput = z.object({ ...key, owned_item_id: uuid, ...expected }).strict();
const members = z.array(ownedItemRef).max(50).transform(v => [...v].sort((a, b) => a.id.localeCompare(b.id)));
export const createOutfitInput = z.object({ ...key, name: title, note: wardrobeNote.default(""), items: members.default([]), expected_revisions: expectedRevisions.default([]) }).strict();
export const correctOutfitInput = z.object({ ...key, outfit_id: uuid, name: title, note: wardrobeNote, ...expected }).strict();
export const outfitActionInput = z.object({ ...key, outfit_id: uuid, ...expected }).strict();
export const setOutfitItemsInput = outfitActionInput.extend({ items: members }).strict();
export const wearSelection = z.discriminatedUnion("kind", [z.object({ kind: z.literal("items"), items: members }).strict(), z.object({ kind: z.literal("outfit"), outfit: outfitRef, items: members }).strict()]);
const wearFields = { worn_on: wardrobeDate, timezone: wardrobeZone, note: wardrobeNote, activity: activityRef.nullable(), include_unavailable: z.boolean() };
export const createWearInput = z.object({ ...key, ...wearFields, note: wardrobeNote.default(""), activity: activityRef.nullable().default(null), include_unavailable: z.boolean().default(false), selection: wearSelection, ...expected }).strict();
export const correctWearInput = z.object({ ...key, ...wearFields, wear_id: uuid, selection: z.discriminatedUnion("action", [z.object({ action: z.literal("keep") }).strict(), z.object({ action: z.literal("replace"), selection: wearSelection }).strict()]), ...expected }).strict();
export const wearActionInput = z.object({ ...key, wear_id: uuid, ...expected }).strict();
const careFields = { owned_item: ownedItemRef, kind: z.enum(careKinds), performed_on: nullableDate, timezone: wardrobeZone, note: wardrobeNote, task: taskRef.nullable(), activity: activityRef.nullable(), transaction: transactionRef.nullable(), include_unavailable: z.boolean() };
export const createCareInput = z.object({ ...key, ...careFields, performed_on: nullableDate.default(null), note: wardrobeNote.default(""), task: taskRef.nullable().default(null), activity: activityRef.nullable().default(null), transaction: transactionRef.nullable().default(null), include_unavailable: z.boolean().default(false), ...expected }).strict();
export const correctCareInput = z.object({ ...key, ...careFields, care_id: uuid, ...expected }).strict();
export const careActionInput = z.object({ ...key, care_id: uuid, ...expected }).strict();
const list = { status: z.enum(["active", "cancelled", "all"]).default("active"), cursor: z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).optional(), limit: z.number().int().min(1).max(100).default(30) };
export const itemAgeQueryInput = z.object({ as_of: wardrobeDate.optional() }).strict();
export const ownedItemListInput = z.object({ ...list, q: text(100).optional(), item_kind: z.enum(itemKinds).optional(), possession: z.enum(possessions).optional(), season: z.enum(seasons).optional(), purpose: text(100).optional(), location: text(100).optional(), purchase_line_id: uuid.optional(), as_of: wardrobeDate.optional() }).strict();
export const outfitListInput = z.object({ ...list, q: text(100).optional(), owned_item_id: uuid.optional() }).strict();
const dated = { from: wardrobeDate.optional(), to: wardrobeDate.optional() };
const validPeriod = (v: { from?: string; to?: string; undated?: boolean }) => !(v.from && v.to && v.from > v.to) && !(v.undated && (v.from || v.to));
export const wearListInput = z.object({ ...list, ...dated }).strict().refine(validPeriod);
export const careListInput = z.object({ ...list, ...dated, undated: z.boolean().optional(), kind: z.enum(careKinds).optional(), owned_item_id: uuid.optional() }).strict().refine(validPeriod);
export const wardrobeCommandKinds = ["owned_item.create", "owned_item.correct", "owned_item.cancel", "outfit.create", "outfit.correct", "outfit.set_items", "outfit.cancel", "wear.create", "wear.correct", "wear.cancel", "care.create", "care.correct", "care.cancel"] as const;
export type WardrobeCommandKind = typeof wardrobeCommandKinds[number];
export interface WardrobeRecordDto extends RecordRef { status: string; certainty: string; source_item_id: string | null }
export interface WardrobePage<T> { items: T[]; total_count: number; has_more: boolean; next_cursor: string | null }
export type ClothingDto = z.infer<typeof clothingInput>;
export interface ItemAge { as_of: string | null; acquired_age_days: number | null; purchase_age_days: number | null; acquired_future: boolean | null; purchase_future: boolean | null }
export interface PurchaseProofDto { line: WardrobeRecordDto; product: WardrobeRecordDto & { name: string; product_kind: string }; purchase: WardrobeRecordDto & { title: string; purchased_on: string | null } }
export interface OwnedItemDto extends WardrobeRecordDto { name: string; note: string; item_kind: typeof itemKinds[number]; possession: typeof possessions[number]; disposed_on: string | null; acquired_on: string | null; location: string | null; purchase_line_id: string | null; clothing: ClothingDto | null; images: string[]; domains: Domain[]; purchase_proof: PurchaseProofDto | null; age: ItemAge }
/** available is eligibility for a new wear selection without historical opt-in. */
export interface ItemAvailabilityDto extends WardrobeRecordDto { name: string; item_kind: OwnedItemDto["item_kind"]; possession: OwnedItemDto["possession"]; available: boolean }
export interface OutfitDto extends WardrobeRecordDto { name: string; note: string; items: ItemAvailabilityDto[] }
export interface WearSnapshotDto { owned_item_id: string; item_name: string; item_revision: number; current: ItemAvailabilityDto }
export interface WearDto extends WardrobeRecordDto { worn_on: string; timezone: string; note: string; outfit_id: string | null; activity: WardrobeRecordDto | null; items: WearSnapshotDto[] }
export interface CareDto extends WardrobeRecordDto { owned_item: ItemAvailabilityDto & { care_eligible: boolean }; kind: typeof careKinds[number]; performed_on: string | null; timezone: string; note: string; task: WardrobeRecordDto | null; activity: WardrobeRecordDto | null; transaction: WardrobeRecordDto | null }
