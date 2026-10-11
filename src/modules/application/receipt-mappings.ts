import { randomUUID } from "node:crypto";
import { DomainError, type AppState, type CommandResult } from "../../contracts/domain";
import { isReceiptStockLine, mappingKey, type ReceiptInventoryStock } from "../../contracts/receipt-suggestions";
import type { ReceiptDraft } from "../../contracts/receipt-math";
import type { ValidatedCommand } from "./commands";

export function receiptMappingTombstones(state: Pick<AppState, "receipt_mappings" | "lifestyle" | "deleted_ids">, deleted: ReadonlySet<string>) {
  const old = state.receipt_mappings ?? [];
  const products = new Map(state.lifestyle.products.map(p => [p.id, p]));
  state.receipt_mappings = old.filter(m => !deleted.has(m.id) && !deleted.has(m.product_id) && products.get(m.product_id)?.unit === m.unit);
  const kept = new Set(state.receipt_mappings.map(m => m.id));
  const removed = old.filter(m => !kept.has(m.id));
  if (removed.length) state.deleted_ids = [...new Set([...state.deleted_ids, ...removed.map(m => m.id)])];
}
export function validateReceiptMappings(state: Pick<AppState, "receipt_mappings" | "lifestyle">) {
  const mappings = state.receipt_mappings ?? [];
  const products = new Map(state.lifestyle.products.map(p => [p.id, p]));
  if (mappings.length > 10000 || new Set(mappings.map(m => m.id)).size !== mappings.length || new Set(mappings.map(mappingKey)).size !== mappings.length || mappings.some(m => products.get(m.product_id)?.unit !== m.unit))
    throw new DomainError("invalid_backup", "商品名の対応・単位・参照先が不正です。");
}
export function learnReceiptMappings(state: AppState, draft: ReceiptDraft, stocks: ReceiptInventoryStock[], now: Date) {
  state.receipt_mappings ??= [];
  const choices = new Map<string, Set<string>>();
  for (const stock of stocks) {
    const line = draft.items[stock.index];
    if (!line || !isReceiptStockLine(line) || stock.quantity === null) continue;
    const key = mappingKey({ ...line, store: draft.store, source_unit: line.unit });
    const factor = line.quantity !== null && line.unit.trim() ? stock.quantity / line.quantity : null;
    const values = choices.get(key) ?? new Set<string>(); values.add(JSON.stringify([stock.product_id, stock.unit, factor])); choices.set(key, values);
  }
  const ambiguous = new Set([...choices].filter(([, values]) => values.size > 1).map(([key]) => key));
  const removed = state.receipt_mappings.filter(m => ambiguous.has(mappingKey(m)));
  state.receipt_mappings = state.receipt_mappings.filter(m => !ambiguous.has(mappingKey(m)));
  if (removed.length) state.deleted_ids = [...new Set([...state.deleted_ids, ...removed.map(m => m.id)])];
  const mappingByKey = new Map(state.receipt_mappings.map(m => [mappingKey(m), m]));
  for (const stock of stocks) {
    const line = draft.items[stock.index];
    if (!line || !isReceiptStockLine(line) || stock.quantity === null) continue;
    const fields = { store: draft.store, name: line.name, raw_name: line.raw_name, source_unit: line.unit };
    if (ambiguous.has(mappingKey(fields))) continue;
    const key = mappingKey(fields);
    const existing = mappingByKey.get(key);
    const factor = line.quantity !== null && line.unit.trim() ? stock.quantity / line.quantity : null;
    const value = { ...fields, product_id: stock.product_id, unit: stock.unit, factor: factor !== null && Number.isFinite(factor) && factor <= 1_000_000 ? factor : null, confirmed_at: now.toISOString() };
    if (existing) Object.assign(existing, value, { version: existing.version + 1 });
    else if (state.receipt_mappings.length < 10000) {
      const created = { ...value, id: randomUUID(), version: 1 }; state.receipt_mappings.push(created); mappingByKey.set(key, created);
    }
  }
  validateReceiptMappings(state);
}
export function applyReceiptMapping(state: AppState, command: ValidatedCommand, now: Date): CommandResult | null {
  if (command.kind !== "receipt.mapping.edit" && command.kind !== "receipt.mapping.delete") return null;
  if (command.expected_version !== state.revision) throw new DomainError("version_conflict", "最新の商品名の対応を取得してください。", 409);
  const mapping = state.receipt_mappings?.find(m => m.id === command.payload.id);
  if (!mapping) throw new DomainError("not_found", "商品名の対応がありません。", 404);
  if (command.kind === "receipt.mapping.delete") {
    state.receipt_mappings = state.receipt_mappings!.filter(m => m.id !== mapping.id); state.deleted_ids = [...new Set([...state.deleted_ids, mapping.id])];
  } else {
    const p = state.lifestyle.products.find(p => p.id === command.payload.product_id && p.unit === command.payload.unit);
    if (!p) throw new DomainError("receipt_stock", "商品と在庫の単位を確認してください。");
    Object.assign(mapping, command.payload, { version: mapping.version + 1, confirmed_at: now.toISOString() });
  }
  return { revision: state.revision, id: mapping.id, message: "商品名の対応を更新しました。登録済みの購入は変更しません。" };
}
