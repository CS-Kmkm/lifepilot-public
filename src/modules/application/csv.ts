import { createHash } from "node:crypto";
import { csvKey, previewCsv } from "../../contracts/csv";
import { DomainError, type AppState, type CommandResult } from "../../contracts/domain";
import { localDate } from "../rules";
import { validateCommand, type ValidatedCommand } from "./commands";
import { applyLifestyle } from "./lifestyle";

/** Stable identity also lets the existing tombstone lifecycle prevent resurrection after deletion. */
export function csvIdentity(key: string): string {
  const hex = createHash("sha256").update(`lifepilot:csv:v1:${key}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
export function applyCsv(state: AppState, command: ValidatedCommand, now: Date): CommandResult | null {
  if (command.kind !== "csv.import") return null;
  if (command.expected_version !== state.revision) throw new DomainError("version_conflict", "最新の記録でCSVのプレビューを確認してください", 409);
  let preview;
  try { preview = previewCsv(command.payload.text, state.lifestyle.expenses, localDate(now, state.timezone)); }
  catch (error) { throw new DomainError("invalid_input", error instanceof Error ? error.message : "CSVを確認してください"); }
  const rows = command.payload.selected_rows.map(n => preview.find(row => row.row === n));
  const invalid = rows.flatMap((row, index) => !row?.value || row.errors.length || row.duplicate || state.deleted_ids.includes(csvIdentity(csvKey(row.value))) || state.lifestyle.expenses.some(entry => entry.id === csvIdentity(csvKey(row.value!))) ? [command.payload.selected_rows[index]] : []);
  if (invalid.length) throw new DomainError("csv_invalid_selection", `行${invalid.join("、")}にエラー・重複・削除済みの取引があります。選択を解除して再確認してください`, 409);
  for (const row of rows) {
    const { external_id: _externalId, ...fields } = row!.value!;
    const key = csvKey(row!.value!);
    const result = applyLifestyle(state, validateCommand({ kind: "transaction.save", operation_key: command.operation_key, expected_version: command.expected_version,
      payload: { ...fields, currency: "JPY", account_id: null, destination_account_id: null, refund_of: null, allocations: [{ category: fields.category, amount: fields.amount }] } }), now)!;
    const entry = state.lifestyle.expenses.find(e => e.id === result.id)!;
    entry.id = csvIdentity(key); entry.csv_key = key;
  }
  return { revision: state.revision, message: `${rows.length}件の取引を取り込みました` };
}
