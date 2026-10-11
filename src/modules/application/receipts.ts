import { learnReceiptMappings } from "./receipt-mappings";
import { isReceiptStockLine } from "../../contracts/receipt-suggestions";
import { createHash } from "node:crypto";
import { DomainError, type AppState, type CommandResult } from "../../contracts/domain";
import { MAX_RECEIPT_BYTES, MAX_RECEIPT_STORAGE, MAX_RECEIPT_JSON_BYTES, base64Length, duplicateExpenses, duplicateReceiptPurchases, partOfSplitReceipt, purchasedQuantity, receiptAllocations, receiptAmounts, receiptHistory, type PortableReceipt, type Receipt, type ReceiptMime } from "../../contracts/receipts";
import type { ReceiptOriginalBlob, StateTransaction } from "../../contracts/ports";
import { validateCommand, type ValidatedCommand } from "./commands";
import { applyLifestyle, ensureLifestyle } from "./lifestyle";
import { localDate } from "../rules";

const RECEIPT_IMAGE_ERROR = "JPEG・PNG・WebPの画像（3MiB以内）を選んでください。画像の形式またはハッシュが不正です。";
export function sniffReceiptMime(bytes: Uint8Array): ReceiptMime | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255 ? "image/jpeg"
    : b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? "image/png"
    : b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP" ? "image/webp" : null;
}
/** Validates uploaded bytes once, on entry. Stored originals are trusted afterwards and never re-hashed on routine paths. */
export function receiptOriginalDigest(bytes: Uint8Array, mime: string): string {
  if (!bytes.length || bytes.length > MAX_RECEIPT_BYTES || sniffReceiptMime(bytes) !== mime) throw new DomainError("invalid_image", RECEIPT_IMAGE_ERROR);
  return createHash("sha256").update(bytes).digest("hex");
}
/** Decodes and verifies a portable (backup) original. Runs only when a backup is imported. */
export function portableReceiptBytes(original: PortableReceipt["original"]): Buffer {
  const bytes = Buffer.from(original.base64, "base64");
  if (bytes.toString("base64") !== original.base64 || receiptOriginalDigest(bytes, original.mime) !== original.sha256 || (original.size !== undefined && original.size !== bytes.length))
    throw new DomainError("invalid_image", RECEIPT_IMAGE_ERROR);
  return bytes;
}
/** Converts imported receipts to state metadata after verifying every embedded original. */
export function portableReceiptMetadata(receipts: PortableReceipt[]): { receipts: Receipt[]; blobs: ReceiptOriginalBlob[] } {
  const blobs: ReceiptOriginalBlob[] = [];
  const metadata = receipts.map(({ original: { base64: _base64, ...original }, ...receipt }, index) => {
    const bytes = portableReceiptBytes(receipts[index].original);
    blobs.push({ sha256: original.sha256, mime: original.mime, bytes });
    return { ...receipt, original: { ...original, size: bytes.length } };
  });
  return { receipts: metadata, blobs };
}
/** Metadata-only checks: cost is proportional to the number of receipts, not to stored image bytes. */
export function validateReceipts(receipts: Receipt[]) {
  if (receipts.length > 200) throw new DomainError("receipt_storage", "レシートの保管上限200件を超えています。出力済みの不要な原本を削除してください。");
  if (new Set(receipts.map(r => r.id)).size !== receipts.length || new Set(receipts.map(r => r.original.sha256)).size !== receipts.length)
    throw new DomainError("invalid_backup", "レシートが重複しています。");
  for (const r of receipts) {
    if ((r.status === "processing") !== (r.job !== null) || r.status !== "recorded" && r.expense_ids.length || new Set(r.expense_ids).size !== r.expense_ids.length)
      throw new DomainError("invalid_backup", "レシートの状態が不正です。");
    // IDs of subsequently deleted transactions are historical references, never recreated facts.
  }
  if (receipts.reduce((sum, r) => sum + r.original.size, 0) > MAX_RECEIPT_STORAGE) throw new DomainError("receipt_storage", "レシート画像の保管上限32MiBを超えています。出力済みの不要な原本を削除してください。");
  validateReceiptStorage(receipts);
}
/** Bounds the portable size: serialized metadata plus the base64 text a backup will embed for each original. */
export function validateReceiptStorage(receipts: Receipt[]) {
  // Each exported original adds `,"base64":"…"` to its JSON: the text plus 12 characters of field syntax.
  const embedded = receipts.reduce((sum, r) => sum + base64Length(r.original.size) + 12, 0);
  if (Buffer.byteLength(JSON.stringify(receipts), "utf8") + embedded > MAX_RECEIPT_JSON_BYTES)
    throw new DomainError("receipt_storage", "レシートの画像・明細・履歴の保管上限を超えています。出力済みの不要な原本を削除してください。");
}
export async function restoreReceipts(receipts: PortableReceipt[], deleted: Set<string>, now: Date, tx: StateTransaction): Promise<Receipt[]> {
  const kept = portableReceiptMetadata(receipts.filter(r => !deleted.has(r.id)));
  for (const blob of kept.blobs) await tx.putOriginal(blob);
  for (const r of kept.receipts) {
    r.job = null;
    if (r.status === "processing") { r.status = "failed"; r.error = "復元により解析を停止しました。"; }
    r.version++; receiptHistory(r, "restored", now);
  }
  return kept.receipts;
}
export function applyReceipt(state: AppState, command: ValidatedCommand, now: Date): CommandResult | null {
  if (command.kind !== "receipt.edit" && command.kind !== "receipt.delete" && command.kind !== "receipt.confirm") return null;
  const life = ensureLifestyle(state), p = command.payload;
  if (command.expected_version < state.data_reset_revision! || command.expected_version > state.revision)
    throw new DomainError("version_conflict", "復元後の最新の内容を取得してください。", 409);
  const receipt = state.receipts?.find(r => r.id === p.id);
  if (!receipt) throw new DomainError("not_found", "レシートが見つかりません。", 404);
  if (receipt.version !== p.receipt_version) throw new DomainError("version_conflict", "レシートが更新されています。最新の内容を確認してください。", 409);
  if (command.kind === "receipt.delete") {
    state.receipts = state.receipts!.filter(r => r.id !== receipt.id);
    state.deleted_ids.push(receipt.id);
    return { id: receipt.id, revision: state.revision, message: "原本と解析候補・履歴を削除しました。登録済みの支出・購入は残っています。" };
  }
  if (receipt.status === "recorded") throw new DomainError("receipt_recorded", "登録済みです。金額の訂正は支出、購入の取消は在庫・買い物で行ってください。", 409);
  if (command.kind === "receipt.edit") {
    receiptHistory(receipt, "edited", now); receipt.draft = structuredClone(command.payload.draft);
    receipt.job = null; receipt.status = "draft"; receipt.error = null; receipt.version++;
    validateReceiptStorage(state.receipts!);
    return { id: receipt.id, revision: state.revision, message: "下書きを保存しました。解析中の場合は結果の反映を停止しました。" };
  }
  const confirm = command.payload, draft = confirm.draft;
  if (command.expected_version < state.lifestyle_revision!) throw new DomainError("version_conflict", "支出・在庫が更新されています。最新の内容を確認してください。", 409);
  if (!draft.date || draft.date > localDate(now, state.timezone) || !draft.total || !draft.store.trim())
    throw new DomainError("receipt_required", "購入日（今日以前）・店名・総額（1円以上）を確認してください。");
  if (confirm.use_details && !receiptAmounts(draft)) throw new DomainError("receipt_amounts", "確認した品目の金額が総額を超えています。訂正するか「総額だけ記録」を選んでください。");
  if (confirm.stocks.length && (!confirm.use_details || confirm.link_id))
    throw new DomainError("receipt_stock", "在庫への反映は、金額が確認できる内訳を使う新規支出で選べます。");
  // One receipt line feeds at most one product; several lines (separate packs, discounted and regular) may feed the same product.
  if (new Set(confirm.stocks.map(s => s.index)).size !== confirm.stocks.length) throw new DomainError("receipt_stock", "同じ品目を重複して選ばないでください。");
  if (confirm.account_id && !life.accounts?.some(a => a.id === confirm.account_id)) throw new DomainError("not_found", "選択した口座がありません。", 409);
  const run = (kind: string, payload: Record<string, unknown>) => applyLifestyle(state, validateCommand({ kind, payload, operation_key: command.operation_key, expected_version: command.expected_version }), now)!;
  const ids: string[] = [];
  if (confirm.link_id) {
    const e = life.expenses.find(e => e.id === confirm.link_id);
    if (!e || (e.kind ?? "expense") !== "expense" || e.status !== "paid" || e.confirmation !== "confirmed" || e.date !== draft.date || e.amount !== draft.total)
      throw new DomainError("receipt_link", "同じ日付・総額の確認済み支出を選んでください。既存の支出内容は変更しません。", 409);
    if (partOfSplitReceipt(life.expenses, e)) throw new DomainError("receipt_link", "この支出は別のレシートの一部です。レシート全体をこの支出へ紐付けることはできません。", 409);
    ids.push(e.id);
  } else {
    if ((duplicateExpenses(life.expenses, draft).length || duplicateReceiptPurchases(life.expenses, state.receipts!, draft, receipt.id).length) && !confirm.duplicate_acknowledged)
      throw new DomainError("receipt_duplicate", "同じ日付・総額の支出または登録済みレシートがあります。既存へ紐付けるか、別の購入であることを確認してください。", 409);
    const amounts = receiptAmounts(draft), provenance = { id: receipt.id, date: draft.date, total: draft.total };
    const allocations = receiptAllocations(draft, confirm.category, confirm.use_details);
    const products = new Map<string, typeof confirm.stocks>();
    for (const stock of confirm.stocks) products.set(stock.product_id, [...products.get(stock.product_id) ?? [], stock]);
    for (const [productId, lines] of products) {
      const product = life.products.find(product => product.id === productId);
      for (const stock of lines) if (!draft.items[stock.index] || !isReceiptStockLine(draft.items[stock.index]) || !product || product.unit !== stock.unit || !amounts || amounts[stock.index] <= 0)
        throw new DomainError("receipt_stock", "商品・単位・品目の金額を確認してください。");
      const planned = life.shopping.find(s => s.product_id === productId && s.status === "needed");
      // The plan is compared with everything bought of the product on this receipt. The receipt is the purchase fact,
      // but the list is the user's plan: a different total needs explicit approval.
      const purchased = purchasedQuantity(lines)!;
      if (planned && purchased !== planned.quantity && !confirm.plan_updates.includes(productId))
        throw new DomainError("receipt_plan_quantity", `「${product!.name}」の買い物予定は${planned.quantity}${product!.unit}、今回の購入は合計${purchased}${product!.unit}です。購入実績に合わせるか確認してください。`, 409);
      for (const [n, stock] of [...lines].sort((a, b) => a.index - b.index).entries()) {
        const line = draft.items[stock.index];
        // Each line is its own lot with its own expiry and amount. The earliest line is recorded on the planned item
        // and later lines as additional purchases, which together fulfil the plan.
        let shopping = n === 0 ? planned : undefined;
        if (shopping && shopping.quantity !== stock.quantity) { shopping.quantity = stock.quantity; shopping.version++; }
        if (!shopping) {
          const result = run("shopping.add", { product_id: productId, quantity: stock.quantity });
          shopping = life.shopping.find(s => s.id === result.id)!;
        }
        run("shopping.purchase", { id: shopping.id, date: draft.date, amount: amounts![stock.index], category: line.category, store: draft.store, expiry: stock.expiry });
        const expense = life.expenses.find(e => e.id === shopping!.expense_id)!;
        expense.source = "receipt"; expense.account_id = confirm.account_id; expense.receipt = provenance;
        ids.push(expense.id);
        allocations.find(a => a.category === line.category)!.amount -= amounts![stock.index];
      }
    }
    const remaining = allocations.filter(a => a.amount > 0), amount = remaining.reduce((sum, a) => sum + a.amount, 0);
    if (amount > 0) {
      const id = run("transaction.save", { kind: "expense", date: draft.date, title: `${draft.store}の買い物`.slice(0, 200), amount, category: remaining[0].category, store: draft.store, status: "paid", currency: "JPY", source: "receipt", confirmation: "confirmed", account_id: confirm.account_id, destination_account_id: null, refund_of: null, allocations: remaining }).id!;
      life.expenses.find(e => e.id === id)!.receipt = provenance;
      ids.push(id);
    }
  }
  if (!confirm.link_id && ids.length > 1) for (const e of life.expenses) if (e.receipt?.id === receipt.id) e.receipt.split = true;
  learnReceiptMappings(state, draft, confirm.stocks, now);
  receiptHistory(receipt, confirm.link_id ? "linked" : "recorded", now);
  receipt.draft = structuredClone(draft); receipt.expense_ids = ids; receipt.status = "recorded"; receipt.job = null; receipt.error = null; receipt.version++;
  validateReceiptStorage(state.receipts!);
  return { id: receipt.id, revision: state.revision, message: confirm.link_id ? "既存の支出へ紐付けました。支出は増えていません。" : `合計${draft.total.toLocaleString("ja-JP")}円を登録しました${confirm.stocks.length ? `。${confirm.stocks.length}品目を入庫しました` : ""}。` };
}
