import type { Product, ShoppingItem } from "./lifestyle";
import type { ReceiptDraft } from "./receipt-math";

export interface ReceiptMapping {
  id: string; version: number; store: string; name: string; raw_name: string; source_unit: string;
  product_id: string; unit: string; factor: number | null; confirmed_at: string;
}
export type ReceiptInventoryStock = { index: number; product_id: string; quantity: number | null; unit: string; expiry: string | null };
export interface ReceiptSuggestion { product_id: string; quantity: number | null; unit: string; evidence: string[]; }
export const isReceiptStockLine = (line: ReceiptDraft["items"][number]) => line.amount !== null && line.amount > 0;
/** Preserve numbers, sizes, pack counts and meaningful punctuation. No fuzzy/OCR substitutions. */
export const normalizeReceiptName = (value: string) => value.normalize("NFKC").toLocaleLowerCase("ja-JP").replace(/\s+/gu, "").trim();
export const mappingKey = (value: Pick<ReceiptMapping, "store" | "name" | "raw_name" | "source_unit">) =>
  JSON.stringify([value.store, value.name, value.raw_name, value.source_unit].map(normalizeReceiptName));
const units: Record<string, [string, number]> = { g: ["mass", 1], kg: ["mass", 1000], ml: ["volume", 1], l: ["volume", 1000], "グラム": ["mass", 1], "キログラム": ["mass", 1000], "ミリリットル": ["volume", 1], "リットル": ["volume", 1000] };
export function convertReceiptQuantity(quantity: number | null, from: string, to: string): number | null {
  if (quantity === null || !Number.isFinite(quantity) || quantity <= 0 || !from.trim() || !to.trim()) return null;
  const a = normalizeReceiptName(from), b = normalizeReceiptName(to);
  const factor = a === b ? 1 : units[a] && units[b] && units[a][0] === units[b][0] ? units[a][1] / units[b][1] : null;
  return factor === null ? null : safeQuantity(quantity * factor);
}
function safeQuantity(value: number): number | null {
  return value > 0 && value <= 1_000_000 && Math.abs(value * 1000 - Math.round(value * 1000)) < 0.000001 ? Math.round(value * 1000) / 1000 : null;
}
export function receiptSuggestions(draft: ReceiptDraft, products: Product[], mappings: ReceiptMapping[] = [], shopping: ShoppingItem[] = []): ReceiptSuggestion[][] {
  const active = products.filter(p => p.usage_state !== "retired" && p.kind !== "prepared");
  const productById = new Map(active.map(p => [p.id, p]));
  const productByName = new Map<string, Product[]>();
  for (const p of active) { const key = normalizeReceiptName(p.name); productByName.set(key, [...productByName.get(key) ?? [], p]); }
  const mappingByKey = new Map<string, ReceiptMapping[]>();
  for (const m of mappings) { const key = mappingKey(m); mappingByKey.set(key, [...mappingByKey.get(key) ?? [], m]); }
  const planned = new Set(shopping.filter(s => s.status === "needed").map(s => s.product_id));
  return draft.items.map(line => {
    if (!isReceiptStockLine(line)) return [];
    const key = mappingKey({ ...line, store: draft.store, source_unit: line.unit });
    const learnedByProduct = new Map((mappingByKey.get(key) ?? []).filter(m => productById.get(m.product_id)?.unit === m.unit).map(m => [m.product_id, m]));
    const ids = new Set([...learnedByProduct.keys(), ...[line.name, line.raw_name].flatMap(name => (productByName.get(normalizeReceiptName(name)) ?? []).map(p => p.id))]);
    return [...ids].map(id => {
      const p = productById.get(id)!;
      const learned = learnedByProduct.get(id);
      const quantity = learned?.factor !== null && learned?.factor !== undefined && line.quantity !== null && line.unit.trim() ? safeQuantity(line.quantity * learned.factor) : convertReceiptQuantity(line.quantity, line.unit, p.unit);
      return { product_id: p.id, quantity, unit: p.unit, evidence: [learned ? `この店・商品表記・規格・単位で確認した対応（${learned.confirmed_at.slice(0, 10)}）` : "商品名の完全一致（規格の数字を保持）", ...(planned.has(p.id) ? ["買い物予定にあります（予定数量は購入数量に使いません）"] : []), ...(/値引|割引|ポイント|税額|消費税/.test(line.name) ? ["税・値引に似た表記があります。実際の商品行か確認してください"] : []), quantity === null ? "数量・単位は手入力で確認してください" : `${line.quantity}${line.unit} → ${quantity}${p.unit}`] };
    }).sort((a, b) => a.product_id.localeCompare(b.product_id));
  });
}
